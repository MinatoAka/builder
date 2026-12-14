import * as fs from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { findBrowser } from "./screenshot.ts"

// Klien DevTools Protocol minimal: luncurkan Chrome headless dengan
// remote debugging, navigasi ke URL, jalankan satu expression, tutup.
// Tanpa dependensi — WebSocket adalah global bawaan Node>=22/Bun.

export interface CdpOptions {
  url: string
  width: number
  height: number
  colorScheme?: string
  timeoutMs: number
  browserPath?: string
  signal?: AbortSignal
  /** expression JS yang dievaluasi setelah halaman selesai dimuat */
  expression: string
}

export type CdpResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address() as net.AddressInfo
      s.close(() => resolve(addr.port))
    })
    s.on("error", reject)
  })
}

async function fetchJson(url: string, timeoutMs: number): Promise<any> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ctl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

class CdpClient {
  private ws: any
  private nextId = 1
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private listeners = new Map<string, ((params: any) => void)[]>()

  constructor(ws: any) {
    this.ws = ws
    ws.onmessage = (ev: any) => {
      let msg: any
      try {
        msg = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!
        this.pending.delete(msg.id)
        if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)))
        else p.resolve(msg.result)
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params)
      }
    }
  }

  on(method: string, fn: (params: any) => void): void {
    const arr = this.listeners.get(method) ?? []
    arr.push(fn)
    this.listeners.set(method, arr)
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<any> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP ${method} timeout`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(err as Error)
      }
    })
  }

  waitFor(method: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`menunggu ${method} timeout`)), timeoutMs)
      this.on(method, () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  close(): void {
    try {
      this.ws.close()
    } catch {}
  }
}

async function killChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return
  try {
    child.kill("SIGTERM")
  } catch {}
  const exited = await Promise.race([
    new Promise<boolean>((r) => child.once("close", () => r(true))),
    sleep(2000).then(() => false),
  ])
  if (!exited) {
    try {
      child.kill("SIGKILL")
    } catch {}
  }
}

export async function runInBrowser(opts: CdpOptions): Promise<CdpResult> {
  const browser = findBrowser(opts.browserPath)
  if (!browser) {
    return {
      ok: false,
      error:
        "browser tidak ditemukan (cari chromium/google-chrome di PATH). Install chromium, atau set opsi browserPath / env BUILDER_BROWSER",
    }
  }
  if (opts.signal?.aborted) return { ok: false, error: "dibatalkan" }

  const port = await freePort()
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "builder-cdp-profile-"))
  const args = [
    "--headless",
    "--disable-gpu",
    "--no-sandbox",
    "--hide-scrollbars",
    `--window-size=${opts.width},${opts.height}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${profile}`,
    "about:blank",
  ]

  const child = spawn(browser, args, { stdio: ["ignore", "ignore", "ignore"] })
  let client: CdpClient | undefined

  const cleanup = async () => {
    client?.close()
    await killChild(child)
    try {
      fs.rmSync(profile, { recursive: true, force: true })
    } catch {}
  }

  try {
    const onAbort = () => {
      void cleanup()
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true })
    try {
      // tunggu endpoint debugging muncul dan ambil target halaman
      const deadline = Date.now() + Math.min(opts.timeoutMs, 10000)
      let wsUrl: string | undefined
      while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error("browser keluar sebelum debugging siap")
        try {
          const targets = await fetchJson(`http://127.0.0.1:${port}/json/list`, 1000)
          const page = (Array.isArray(targets) ? targets : []).find((t: any) => t?.type === "page" && t?.webSocketDebuggerUrl)
          if (page) {
            wsUrl = page.webSocketDebuggerUrl
            break
          }
        } catch {}
        await sleep(200)
      }
      if (!wsUrl) throw new Error("endpoint debugging browser tidak merespons")

      const WS = (globalThis as any).WebSocket
      if (typeof WS !== "function") throw new Error("WebSocket tidak tersedia di runtime ini")
      const ws = new WS(wsUrl)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("koneksi WebSocket CDP timeout")), 10000)
        ws.onopen = () => {
          clearTimeout(timer)
          resolve()
        }
        ws.onerror = (e: any) => {
          clearTimeout(timer)
          reject(e instanceof Error ? e : new Error("koneksi WebSocket CDP gagal"))
        }
      })
      client = new CdpClient(ws)

      await client.send("Page.enable")
      await client.send("Runtime.enable")
      if (opts.colorScheme === "light" || opts.colorScheme === "dark") {
        await client
          .send("Emulation.setEmulatedMedia", {
            features: [{ name: "prefers-color-scheme", value: opts.colorScheme }],
          })
          .catch(() => {})
      }

      const loaded = client.waitFor("Page.loadEventFired", opts.timeoutMs)
      await client.send("Page.navigate", { url: opts.url })
      await loaded.catch(async () => {
        // beberapa SPA tidak menembakkan load tepat waktu — cek readyState sebagai fallback
        const r = await client!.send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true })
        if (r?.result?.value !== "complete" && r?.result?.value !== "interactive") {
          throw new Error(`halaman tidak selesai dimuat: ${opts.url}`)
        }
      })

      const evaluated = await client.send(
        "Runtime.evaluate",
        { expression: opts.expression, returnByValue: true, awaitPromise: true },
        opts.timeoutMs,
      )
      if (evaluated?.exceptionDetails) {
        const detail =
          evaluated.exceptionDetails.exception?.description ??
          evaluated.exceptionDetails.text ??
          "exception saat evaluasi di halaman"
        throw new Error(String(detail).split("\n")[0].slice(0, 300))
      }
      return { ok: true, value: evaluated?.result?.value }
    } finally {
      opts.signal?.removeEventListener("abort", onAbort)
    }
  } catch (err) {
    return { ok: false, error: (err as Error).message ?? String(err) }
  } finally {
    await cleanup()
  }
}
