import { spawn, type ChildProcess } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import type { CdpNetworkEntry, CdpOptions, CdpResult } from "./cdp.ts"

// Klien untuk vpanda-helper: binary stdio JSON dari repo v-panda
// (wrapper V di atas Lightpanda via CDP). Jalur ini opt-in lewat opsi
// `vpandaHelperPath` — bila kosong, builder memakai klien CDP TS di
// cdp.ts seperti sebelumnya, tanpa perubahan perilaku.
//
// Protokol helper: satu request JSON per baris di stdin
// ({"id":N,"op":"...","page":1,...}), satu respons JSON per baris di
// stdout ({"id":N,"ok":true,"result":...} atau {"ok":false,"error":...}).
// Log engine/library masuk ke stderr helper dan di sini dibuang agar
// protokol stdout tetap bersih.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface Pending {
  resolve: (v: any) => void
  reject: (e: Error) => void
  timer: NodeJS.Timeout
}

class HelperClient {
  readonly child: ChildProcess
  private decoder = new StringDecoder("utf8")
  private buffer = ""
  private nextId = 0
  private pending = new Map<number, Pending>()
  spawnError: Error | undefined
  private exited = false

  constructor(helperPath: string) {
    this.child = spawn(helperPath, [], { stdio: ["pipe", "pipe", "pipe"] })
    this.child.on("error", (e) => {
      this.spawnError = e
      this.failAll(new Error(`gagal menjalankan vpanda-helper: ${e.message}`))
    })
    this.child.on("exit", () => {
      this.exited = true
      this.failAll(new Error("vpanda-helper keluar sebelum selesai"))
    })
    this.child.stdout?.on("data", (d: Buffer) => this.onData(d))
    // Drain stderr supaya pipe tidak penuh oleh log engine.
    this.child.stderr?.on("data", () => {})
  }

  private onData(d: Buffer): void {
    this.buffer += this.decoder.write(d)
    let idx: number
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (!line) continue
      let resp: { id: number; ok: boolean; result?: any; error?: string }
      try {
        resp = JSON.parse(line)
      } catch {
        continue
      }
      const p = this.pending.get(resp.id)
      if (!p) continue
      this.pending.delete(resp.id)
      clearTimeout(p.timer)
      if (resp.ok) p.resolve(resp.result)
      else p.reject(new Error(resp.error ?? "helper error"))
    }
  }

  private failAll(err: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
  }

  killNow(): void {
    try {
      this.child.kill("SIGKILL")
    } catch {}
    this.failAll(new Error("dibatalkan"))
  }

  call(op: string, fields: Record<string, unknown>, timeoutMs: number): Promise<any> {
    if (this.spawnError) {
      return Promise.reject(new Error(`gagal menjalankan vpanda-helper: ${this.spawnError.message}`))
    }
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`vpanda-helper timeout pada op ${op}`))
      }, Math.max(250, timeoutMs))
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.child.stdin?.write(JSON.stringify({ id, op, ...fields }) + "\n")
      } catch (e) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(e as Error)
      }
    })
  }

  async close(): Promise<void> {
    if (!this.exited) {
      try {
        await this.call("close", {}, 1000)
      } catch {}
      try {
        this.child.kill("SIGKILL")
      } catch {}
      const exited = new Promise<void>((r) => this.child.once("exit", () => r()))
      await Promise.race([exited, sleep(2000)])
    }
    this.child.stdin?.destroy()
    this.child.stdout?.destroy()
    this.child.stderr?.destroy()
    this.failAll(new Error("vpanda-helper ditutup"))
  }
}

/**
 * Jalankan satu alur CDP (navigasi → tunggu → satu expression) lewat
 * vpanda-helper, dengan bentuk hasil yang sama persis seperti
 * runInLightpanda di cdp.ts. Perbedaan sadar dari jalur TS:
 * - warna tema hanya light/dark seperti builder; backend tanpa
 *   Emulation (Lightpanda) menghasilkan error yang sama bentuknya.
 * - timeout per-op ditegakkan klien dari deadline keseluruhan; pesan
 *   timeout waitForSelector/waitForFunction mempertahankan pola teks
 *   lama supaya penanganan handoff di webfetch tetap bekerja.
 * - entri jaringan helper tidak membawa header selain subset keamanan
 *   builder (sudah difilter di sisi v-panda); nilai cookie tidak pernah
 *   ikut — hanya nama/atribut, sama seperti jalur TS.
 */
export async function runViaVpandaHelper(helperPath: string, opts: CdpOptions): Promise<CdpResult> {
  if (opts.signal?.aborted) return { ok: false, error: "dibatalkan" }
  const deadline = Date.now() + Math.max(1000, opts.timeoutMs)
  const remaining = () => Math.max(250, deadline - Date.now())
  const client = new HelperClient(helperPath)
  let aborted = false
  const onAbort = () => {
    aborted = true
    client.killNow()
  }
  opts.signal?.addEventListener("abort", onAbort, { once: true })
  try {
    if (client.spawnError) {
      throw new Error(`gagal menjalankan vpanda-helper: ${client.spawnError.message}`)
    }
    await client.call(
      "launch",
      { backend: "lightpanda", ...(opts.browserPath ? { binary: opts.browserPath } : {}) },
      remaining(),
    )
    const page = (await client.call("new_page", {}, remaining()) as { page: number }).page
    if (opts.colorScheme === "light" || opts.colorScheme === "dark") {
      try {
        await client.call("emulate_color_scheme", { page, scheme: opts.colorScheme }, remaining())
      } catch (e) {
        throw new Error(`gagal menerapkan tema ${opts.colorScheme}: ${(e as Error).message}`)
      }
    }
    await client.call("goto", { page, url: opts.url, timeout_ms: remaining() }, remaining())
    if (opts.waitUntil === "networkidle") {
      await client.call(
        "wait_for_network_idle",
        { page, quiet_ms: opts.networkIdleMs ?? 500 },
        remaining(),
      )
    }
    if (opts.waitForSelector) {
      try {
        await client.call(
          "wait_for_selector",
          { page, selector: opts.waitForSelector },
          Math.max(250, opts.waitForTimeoutMs ?? remaining()),
        )
      } catch (e) {
        throw new Error(`waitForSelector timeout: ${opts.url} (${(e as Error).message})`)
      }
    }
    if (opts.waitForFunction) {
      try {
        await client.call(
          "wait_for_function",
          { page, expr: opts.waitForFunction },
          Math.max(250, opts.waitForTimeoutMs ?? remaining()),
        )
      } catch (e) {
        throw new Error(`waitForFunction timeout: ${opts.url} (${(e as Error).message})`)
      }
    }
    const value = await client.call("evaluate_any", { page, expr: opts.expression }, remaining())
    let network: CdpNetworkEntry[] | undefined
    if (opts.collectNetwork) {
      const raw = (await client.call("network_log", {}, remaining())) as {
        entries?: Array<Record<string, any>>
      }
      network = (raw.entries ?? []).map((e) => ({
        url: String(e.url ?? ""),
        method: String(e.method ?? ""),
        status: Number(e.status ?? 0),
        type: String(e.resource_type ?? ""),
        resourceType: String(e.resource_type ?? ""),
        mimeType: String(e.mime_type ?? ""),
        headers: (e.headers ?? {}) as Record<string, string>,
        setCookieNames: (e.set_cookie_names ?? []) as string[],
        setCookieAttrs: (e.set_cookie_attrs ?? []) as string[],
        timestamp: Number(e.timestamp ?? 0),
      }))
    }
    return { ok: true, value, ...(network ? { network } : {}) }
  } catch (e) {
    return { ok: false, error: aborted ? "dibatalkan" : (e as Error).message }
  } finally {
    opts.signal?.removeEventListener("abort", onAbort)
    await client.close()
  }
}
