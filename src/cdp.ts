import * as fs from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import { BROWSER_NOT_FOUND_ERROR, CHROME_BASE_ARGS, findBrowser } from "./screenshot.ts"
import { LIGHTPANDA_NOT_FOUND_ERROR, buildLightpandaServeArgs, findLightpanda } from "./lightpanda.ts"
import { runViaVpandaHelper } from "./vpanda-helper.ts"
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
  /**
   * Path biner vpanda-helper (repo v-panda, protokol stdio JSON).
   * Bila diset, runInLightpanda memakai helper itu alih-alih klien
   * CDP TS di file ini. Default kosong = jalur TS lama, perilaku
   * tak berubah.
   */
  vpandaHelperPath?: string
  signal?: AbortSignal
  /** expression JS yang dievaluasi setelah halaman selesai dimuat */
  expression: string
  /**
   * Kumpulkan request/response jaringan selama navigasi (Network domain)
   * untuk audit runtime. Default false: jalur lama tidak berubah.
   */
  collectNetwork?: boolean
  /**
   * Kenyamanan gaya Puppeteer (opt-in; default perilaku lama "load"):
   * "networkidle" menunggu tidak ada request jaringan menggantung
   * selama networkIdleMs sebelum expression utama dijalankan.
   */
  waitUntil?: "load" | "networkidle"
  networkIdleMs?: number
  /** Tunggu sampai expression ini truthy (polling dari client) sebelum expression utama. */
  waitForFunction?: string
  /** Sugar waitForFunction: tunggu elemen yang cocok dengan selector CSS. */
  waitForSelector?: string
  /** Batas tahap waitFor* (ms); default sisa timeoutMs keseluruhan. */
  waitForTimeoutMs?: number
}

export interface CdpNetworkEntry {
  url: string
  method: string
  status: number
  type: string
  resourceType: string
  mimeType: string
  headers: Record<string, string>
  /** Nama cookie dari tajuk Set-Cookie respons (tanpa nilai). */
  setCookieNames: string[]
  /** Tajuk Set-Cookie mentah (nama + atribut, TANPA nilai cookie). */
  setCookieAttrs: string[]
  timestamp: number
}

export type CdpResult =
  | { ok: true; value: unknown; network?: CdpNetworkEntry[] }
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

export class CdpClient {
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

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000, sessionId?: string): Promise<any> {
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
        this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(err as Error)
      }
    })
  }

  /** Daftarkan listener event tetap; dikembalikan fungsi lepas. */
  on(method: string, fn: (params: any) => void): () => void {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set())
    const waiter: Waiter = { fn, reject: () => {} }
    this.listeners.get(method)!.add(waiter)
    return () => {
      this.listeners.get(method)?.delete(waiter)
    }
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

async function runBrowserCore(opts: CdpOptions, kind: "chrome" | "lightpanda"): Promise<CdpResult> {
  if (opts.signal?.aborted) return { ok: false, error: "dibatalkan" }
  const browser = kind === "lightpanda" ? findLightpanda(opts.browserPath) : findBrowser(opts.browserPath)
  if (!browser) return { ok: false, error: kind === "lightpanda" ? LIGHTPANDA_NOT_FOUND_ERROR : BROWSER_NOT_FOUND_ERROR }

  const deadline = Date.now() + Math.max(1000, opts.timeoutMs)
  const remaining = () => Math.max(250, deadline - Date.now())

  let child: ChildProcess | undefined
  let client: CdpClient | undefined
  let socket: any
  let profile: string | undefined
  let sessionId: string | undefined
  let targetId: string | undefined
  let spawnError: string | undefined
  let stderrTail = ""
  const stderrDecoder = new StringDecoder("utf8")
  let cleanupPromise: Promise<void> | undefined
  let cancelSeen = false

  const cleanup = (): Promise<void> => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        try {
          if (targetId && client) await client.send("Target.closeTarget", { targetId }, 2000)
        } catch {}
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
    let args: string[]
    if (kind === "lightpanda") {
      args = buildLightpandaServeArgs(port)
    } else {
      profile = fs.mkdtempSync(path.join(os.tmpdir(), "builder-cdp-profile-"))
      args = [
        ...CHROME_BASE_ARGS,
        `--window-size=${opts.width},${opts.height}`,
        `--remote-debugging-port=${port}`,
        "--remote-debugging-address=127.0.0.1",
        `--user-data-dir=${profile}`,
        "about:blank",
      ]
    }
    child = spawn(browser, args, {
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
      // Telemetri upstream aktif secara default; jalur plugin tidak
      // boleh menyetor pemakaian ke pihak ketiga secara diam-diam.
      ...(kind === "lightpanda" ? { env: { ...process.env, LIGHTPANDA_DISABLE_TELEMETRY: "true" } } : {}),
    })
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
        if (kind === "lightpanda") {
          // Lightpanda: /json/list selalu kosong; endpoint browser-level
          // (WebSocketDebuggerUrl) ada di /json/version.
          const version = await fetchJson(
            `http://127.0.0.1:${port}/json/version`,
            Math.min(1000, remaining()),
            opts.signal,
          )
          if (typeof version?.webSocketDebuggerUrl === "string" && version.webSocketDebuggerUrl) {
            wsUrl = version.webSocketDebuggerUrl
          }
        } else {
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
          }
        }
        if (wsUrl) break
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

    if (kind === "lightpanda") {
      const created = await client.send("Target.createTarget", { url: "about:blank" }, remaining())
      targetId = typeof created?.targetId === "string" ? created.targetId : undefined
      if (!targetId) throw new Error("Target.createTarget tidak mengembalikan targetId")
      const attached = await client.send("Target.attachToTarget", { targetId, flatten: true }, remaining())
      sessionId = typeof attached?.sessionId === "string" ? attached.sessionId : undefined
      if (!sessionId) throw new Error("Target.attachToTarget tidak mengembalikan sessionId")
    }

    await client.send("Page.enable", {}, remaining(), sessionId)
    await client.send("Runtime.enable", {}, remaining(), sessionId)
    const networkEntries: CdpNetworkEntry[] = []
    let offNetwork: (() => void) | undefined
    const inFlight = new Set<string>()
    if (opts.collectNetwork || opts.waitUntil === "networkidle") {
      await client.send("Network.enable", {}, remaining(), sessionId)
      if (opts.waitUntil === "networkidle") {
        client.on("Network.requestWillBeSent", (p: any) => {
          if (typeof p?.requestId === "string") inFlight.add(p.requestId)
        })
        const settled = (p: any) => {
          if (typeof p?.requestId === "string") inFlight.delete(p.requestId)
        }
        client.on("Network.loadingFinished", settled)
        client.on("Network.loadingFailed", settled)
      }
      const byId = new Map<string, CdpNetworkEntry>()
      const toEntry = (p: any): CdpNetworkEntry | undefined => {
        const req = p?.response ?? {}
        const url = typeof req.url === "string" ? req.url : ""
        if (!url || url.startsWith("data:") || url.startsWith("blob:")) return undefined
        const headers: Record<string, string> = {}
        let setCookieNames: string[] = []
        let setCookieAttrs: string[] = []
        const rawHeaders = (req.headers ?? {}) as Record<string, unknown>
        for (const [k, v] of Object.entries(rawHeaders)) {
          const lk = k.toLowerCase()
          if (lk === "set-cookie") {
            const raw = String(v)
            // Nilai cookie tidak pernah disimpan — hanya nama + atribut.
            setCookieNames = raw
              .split(/,(?=\s*[^;,=\s]+=)/g)
              .map((part) => part.split("=")[0]?.trim() ?? "")
              .filter(Boolean)
            setCookieAttrs = raw
              .split(/,(?=\s*[^;,=\s]+=)/g)
              .map((part) => {
                const firstEq = part.indexOf("=")
                const head = firstEq >= 0 ? part.slice(0, firstEq) : part
                const rest = firstEq >= 0 ? part.slice(firstEq + 1) : ""
                const semi = rest.indexOf(";")
                return (head + (semi >= 0 ? rest.slice(semi) : "")).trim()
              })
              .filter(Boolean)
          } else if (lk.startsWith("content-security") || lk === "strict-transport-security" || lk === "x-content-type-options" || lk === "x-frame-options" || lk === "referrer-policy" || lk === "permissions-policy" || lk === "cross-origin-resource-policy") {
            headers[lk] = String(v).slice(0, 500)
          }
        }
        return {
          url,
          method: typeof p?.response?.requestMethod === "string" ? p.response.requestMethod : typeof req.requestMethod === "string" ? req.requestMethod : "",
          status: typeof req.status === "number" ? req.status : 0,
          type: typeof p?.type === "string" ? p.type : "",
          resourceType: typeof p?.response?.type === "string" ? p.response.type : "",
          mimeType: typeof req.mimeType === "string" ? req.mimeType : "",
          headers,
          setCookieNames,
          setCookieAttrs,
          timestamp: typeof p?.timestamp === "number" ? p.timestamp : Date.now() / 1000,
        }
      }
      if (opts.collectNetwork) {
        offNetwork = client.on("Network.responseReceived", (p: any) => {
          const entry = toEntry(p)
          if (!entry) return
          const id = typeof p?.requestId === "string" ? p.requestId : ""
          if (id) byId.set(id, entry)
          networkEntries.push(entry)
        })
      }
    }
    if (opts.colorScheme === "light" || opts.colorScheme === "dark") {
      try {
        await client.send(
          "Emulation.setEmulatedMedia",
          { features: [{ name: "prefers-color-scheme", value: opts.colorScheme }] },
          remaining(),
          sessionId,
        )
      } catch (err) {
        throw new Error(`gagal menerapkan tema ${opts.colorScheme}: ${(err as Error).message}`)
      }
    }

    const loaded = client.waitFor("Page.loadEventFired", remaining())
    const nav = await client.send("Page.navigate", { url: opts.url }, remaining(), sessionId)
    if (nav?.errorText) throw new Error(`navigasi gagal: ${nav.errorText}`)
    await loaded.catch(async () => {
      if (opts.signal?.aborted) throw new Error("dibatalkan")
      const r = await client!.send(
        "Runtime.evaluate",
        { expression: "document.readyState", returnByValue: true },
        remaining(),
        sessionId,
      )
      if (r?.result?.value !== "complete" && r?.result?.value !== "interactive") {
        throw new Error(`halaman tidak selesai dimuat: ${opts.url}`)
      }
    })

    if (opts.signal?.aborted) throw new Error("dibatalkan")

    if (opts.waitUntil === "networkidle") {
      const idleMs = Math.min(10000, Math.max(0, opts.networkIdleMs ?? 500))
      let quietSince = inFlight.size === 0 ? Date.now() : 0
      for (;;) {
        if (opts.signal?.aborted || cancelSeen) throw new Error("dibatalkan")
        if (inFlight.size === 0) {
          if (!quietSince) quietSince = Date.now()
          if (Date.now() - quietSince >= idleMs) break
        } else {
          quietSince = 0
        }
        if (Date.now() >= deadline) throw new Error(`networkidle timeout: ${inFlight.size} request masih menggantung`)
        await sleep(50)
      }
    }

    const waitStages: Array<{ kind: string; expr: string }> = []
    if (opts.waitForSelector) {
      waitStages.push({ kind: "waitForSelector", expr: `!!document.querySelector(${JSON.stringify(opts.waitForSelector)})` })
    }
    if (opts.waitForFunction) {
      waitStages.push({ kind: "waitForFunction", expr: opts.waitForFunction })
    }
    for (const stage of waitStages) {
      const stageDeadline = Math.min(
        deadline,
        Date.now() + Math.max(250, opts.waitForTimeoutMs ?? Math.max(250, deadline - Date.now())),
      )
      for (;;) {
        if (opts.signal?.aborted || cancelSeen) throw new Error("dibatalkan")
        let ready = false
        try {
          const r = await client.send("Runtime.evaluate", { expression: stage.expr, returnByValue: true }, remaining(), sessionId)
          ready = !!r?.result?.value
        } catch {
          ready = false // konteks halaman belum siap; polling lanjut sampai batas tahap
        }
        if (ready) break
        if (Date.now() >= stageDeadline) throw new Error(`${stage.kind} timeout: ${opts.url}`)
        await sleep(100)
      }
    }

    const evaluated = await client.send(
      "Runtime.evaluate",
      { expression: opts.expression, returnByValue: true, awaitPromise: true },
      remaining(),
      sessionId,
    )
    if (evaluated?.exceptionDetails) {
      const detail =
        evaluated.exceptionDetails.exception?.description ??
        evaluated.exceptionDetails.text ??
        "exception saat evaluasi di halaman"
      throw new Error(String(detail).split("\n")[0].slice(0, 300))
    }
    offNetwork?.()
    // Entri jaringan dikumpulkan sebelum Page.navigate dipanggil di
    // jalur ini; bila listener dipasang terlambat, hasilnya kosong —
    // kontraknya jelas: collectNetwork harus diminta oleh pemanggil,
    // dan daftar dikembalikan apa adanya.
    return { ok: true, value: evaluated?.result?.value, ...(opts.collectNetwork ? { network: networkEntries } : {}) }
  } catch (err) {
    const message = cancelSeen || opts.signal?.aborted ? "dibatalkan" : ((err as Error).message ?? String(err))
    return { ok: false, error: message }
  } finally {
    opts.signal?.removeEventListener("abort", onAbort)
    await cleanup()
  }
}

/** Chrome/Chromium headless via remote-debugging-port (perilaku lama, tak berubah). */
export async function runInBrowser(opts: CdpOptions): Promise<CdpResult> {
  return runBrowserCore(opts, "chrome")
}

/**
 * Lightpanda via server CDP bawaannya (`lightpanda serve`): endpoint
 * browser-level dari /json/version, halaman lewat
 * Target.createTarget + attachToTarget (flatten). opts.browserPath
 * di sini adalah path biner lightpanda (fallback: env/PATH/~/.local/bin).
 * Bila opts.vpandaHelperPath diset, seluruh alur diserahkan ke
 * vpanda-helper (lihat vpanda-helper.ts).
 */
export async function runInLightpanda(opts: CdpOptions): Promise<CdpResult> {
  if (opts.vpandaHelperPath) {
    return runViaVpandaHelper(opts.vpandaHelperPath, opts)
  }
  return runBrowserCore(opts, "lightpanda")
}
