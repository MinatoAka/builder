import * as fs from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import { BROWSER_NOT_FOUND_ERROR, CHROME_BASE_ARGS, findBrowser } from "./screenshot.ts"
import { childAlive, killProcessGroup } from "./process.ts"
import { fetchWithTimeout } from "./http.ts"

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

async function fetchJson(url: string, timeoutMs: number, signal?: AbortSignal): Promise<any> {
  const res = await fetchWithTimeout(url, timeoutMs, { signal })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return await res.json()
}

interface Waiter {
  fn: (params: any) => void
  reject: (e: Error) => void
}

class CdpClient {
  private ws: any
  private nextId = 1
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private listeners = new Map<string, Set<Waiter>>()
  private closed = false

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
        for (const w of [...(this.listeners.get(msg.method) ?? [])]) {
          try {
            w.fn(msg.params)
          } catch {
            // listener audit tidak boleh mematikan jalur pesan CDP
          }
        }
      }
    }
    ws.onclose = () => this.failAll(new Error("koneksi CDP ditutup"))
    ws.onerror = () => this.failAll(new Error("koneksi CDP error"))
  }

  private failAll(err: Error): void {
    if (this.closed) return
    this.closed = true
    for (const p of this.pending.values()) p.reject(err)
    this.pending.clear()
    for (const set of this.listeners.values()) {
      for (const w of set) w.reject(err)
      set.clear()
    }
    this.listeners.clear()
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<any> {
    if (this.closed) return Promise.reject(new Error("koneksi CDP ditutup"))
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
    if (this.closed) return Promise.reject(new Error("koneksi CDP ditutup"))
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        fn: () => {
          cleanup()
          resolve()
        },
        reject: (e) => {
          cleanup()
          reject(e)
        },
      }
      const cleanup = () => {
        clearTimeout(timer)
        this.listeners.get(method)?.delete(waiter)
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error(`menunggu ${method} timeout`))
      }, timeoutMs)
      if (!this.listeners.has(method)) this.listeners.set(method, new Set())
      this.listeners.get(method)!.add(waiter)
    })
  }

  close(): void {
    try {
      this.ws.close()
    } catch {}
    this.failAll(new Error("koneksi CDP ditutup"))
  }
}

async function waitClosed(child: ChildProcess, ms: number): Promise<boolean> {
  if (!childAlive(child)) return true
  return Promise.race([
    new Promise<boolean>((r) => child.once("close", () => r(true))),
    sleep(ms).then(() => false),
  ])
}

async function killChild(child: ChildProcess): Promise<void> {
  if (!childAlive(child)) return
  killProcessGroup(child)
  if (await waitClosed(child, 2000)) return
  killProcessGroup(child, true)
  await waitClosed(child, 2000)
}

export async function runInBrowser(opts: CdpOptions): Promise<CdpResult> {
  if (opts.signal?.aborted) return { ok: false, error: "dibatalkan" }
  const browser = findBrowser(opts.browserPath)
  if (!browser) return { ok: false, error: BROWSER_NOT_FOUND_ERROR }

  const deadline = Date.now() + Math.max(1000, opts.timeoutMs)
  const remaining = () => Math.max(250, deadline - Date.now())

  let child: ChildProcess | undefined
  let client: CdpClient | undefined
  let socket: any
  let profile: string | undefined
  let spawnError: string | undefined
  let stderrTail = ""
  const stderrDecoder = new StringDecoder("utf8")
  let cleanupPromise: Promise<void> | undefined
  let cancelSeen = false

  const cleanup = (): Promise<void> => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        try {
          client?.close()
        } catch {}
        try {
          socket?.close()
        } catch {}
        if (child) await killChild(child)
        if (profile) {
          try {
            fs.rmSync(profile, { recursive: true, force: true })
          } catch {}
        }
      })()
    }
    return cleanupPromise
  }
  const onAbort = () => {
    cancelSeen = true
    void cleanup()
  }

  try {
    const port = await freePort()
    if (opts.signal?.aborted) throw new Error("dibatalkan")
    profile = fs.mkdtempSync(path.join(os.tmpdir(), "builder-cdp-profile-"))
    const args = [
      ...CHROME_BASE_ARGS,
      `--window-size=${opts.width},${opts.height}`,
      `--remote-debugging-port=${port}`,
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${profile}`,
      "about:blank",
    ]
    child = spawn(browser, args, { detached: true, stdio: ["ignore", "ignore", "pipe"] })
    child.on("error", (err) => {
      spawnError = err.message
    })
    child.stderr?.on("data", (d: Buffer) => {
      stderrTail = (stderrTail + stderrDecoder.write(d)).slice(-2000)
    })
    if (opts.signal?.aborted) throw new Error("dibatalkan")
    opts.signal?.addEventListener("abort", onAbort, { once: true })

    const fail = (msg: string) => {
      const tail = stderrTail.trim().split("\n").filter(Boolean).slice(-2).join(" | ").slice(0, 200)
      throw new Error(tail && !msg.includes(tail) ? `${msg} — ${tail}` : msg)
    }

    // tunggu endpoint debugging muncul dan ambil target halaman
    const pollDeadline = Math.min(deadline, Date.now() + 10000)
    let wsUrl: string | undefined
    while (Date.now() < pollDeadline) {
      if (opts.signal?.aborted || cancelSeen) throw new Error("dibatalkan")
      if (spawnError) fail(`gagal menjalankan browser: ${spawnError}`)
      if (!childAlive(child)) fail("browser keluar sebelum debugging siap")
      try {
        const targets = await fetchJson(
          `http://127.0.0.1:${port}/json/list`,
          Math.min(1000, remaining()),
          opts.signal,
        )
        const page = (Array.isArray(targets) ? targets : []).find(
          (t: any) => t?.type === "page" && t?.webSocketDebuggerUrl,
        )
        if (page) {
          wsUrl = page.webSocketDebuggerUrl
          break
        }
      } catch (e) {
        if (opts.signal?.aborted) throw new Error("dibatalkan")
        if (spawnError) fail(`gagal menjalankan browser: ${spawnError}`)
        void e
      }
      await sleep(200)
    }
    if (!wsUrl) fail("endpoint debugging browser tidak merespons")

    const WS = (globalThis as any).WebSocket
    if (typeof WS !== "function") throw new Error("WebSocket tidak tersedia di runtime ini")
    socket = new WS(wsUrl)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("koneksi WebSocket CDP timeout")), Math.min(10000, remaining()))
      socket.onopen = () => {
        clearTimeout(timer)
        resolve()
      }
      socket.onerror = (e: any) => {
        clearTimeout(timer)
        reject(e instanceof Error ? e : new Error("koneksi WebSocket CDP gagal"))
      }
      socket.onclose = () => {
        clearTimeout(timer)
        reject(new Error("koneksi WebSocket CDP ditutup sebelum terbuka"))
      }
    })
    if (opts.signal?.aborted) throw new Error("dibatalkan")
    client = new CdpClient(socket)

    await client.send("Page.enable", {}, remaining())
    await client.send("Runtime.enable", {}, remaining())
    if (opts.colorScheme === "light" || opts.colorScheme === "dark") {
      try {
        await client.send(
          "Emulation.setEmulatedMedia",
          { features: [{ name: "prefers-color-scheme", value: opts.colorScheme }] },
          remaining(),
        )
      } catch (err) {
        throw new Error(`gagal menerapkan tema ${opts.colorScheme}: ${(err as Error).message}`)
      }
    }

    const loaded = client.waitFor("Page.loadEventFired", remaining())
    const nav = await client.send("Page.navigate", { url: opts.url }, remaining())
    if (nav?.errorText) throw new Error(`navigasi gagal: ${nav.errorText}`)
    await loaded.catch(async () => {
      if (opts.signal?.aborted) throw new Error("dibatalkan")
      const r = await client!.send(
        "Runtime.evaluate",
        { expression: "document.readyState", returnByValue: true },
        remaining(),
      )
      if (r?.result?.value !== "complete" && r?.result?.value !== "interactive") {
        throw new Error(`halaman tidak selesai dimuat: ${opts.url}`)
      }
    })

    if (opts.signal?.aborted) throw new Error("dibatalkan")
    const evaluated = await client.send(
      "Runtime.evaluate",
      { expression: opts.expression, returnByValue: true, awaitPromise: true },
      remaining(),
    )
    if (evaluated?.exceptionDetails) {
      const detail =
        evaluated.exceptionDetails.exception?.description ??
        evaluated.exceptionDetails.text ??
        "exception saat evaluasi di halaman"
      throw new Error(String(detail).split("\n")[0].slice(0, 300))
    }
    return { ok: true, value: evaluated?.result?.value }
  } catch (err) {
    const message = cancelSeen || opts.signal?.aborted ? "dibatalkan" : ((err as Error).message ?? String(err))
    return { ok: false, error: message }
  } finally {
    opts.signal?.removeEventListener("abort", onAbort)
    await cleanup()
  }
}
