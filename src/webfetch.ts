import * as http from "node:http"
import * as https from "node:https"
import * as zlib from "node:zlib"

// Webfetch teroptimasi: fetch URL untuk konteks model dengan fitur
// transport yang tidak dibuka webfetch bawaan — retry+backoff,
// timeout total & per-attempt, rate-limit per host, cookie jar
// sesi, limit redirect, dan cap ukuran. Sengaja BUKAN browser:
// request HTTP polos tanpa eksekusi JavaScript halaman, jadi ringan
// dan aman sebagai data untuk AI (script dibuang saat konversi).
// Catatan: DoH sengaja TIDAK didukung di sini (keputusan pemilik —
// berat di TS/runtime plugin ini); resolusi DNS mengikuti sistem.

export interface FetchState {
  jar: Map<string, Map<string, string>>
  lastByOrigin: Map<string, number>
  chainByOrigin: Map<string, Promise<unknown>>
  /** Cache validator HTTP per URL untuk conditional request
   *  (If-None-Match/If-Modified-Since): respons 304 dilayani dari
   *  cache sesi ini alih-alih mengunduh ulang body yang sama. */
  validators: Map<string, { etag?: string; lastModified?: string; body: Buffer; contentType: string; status: number }>
  /** Agent keep-alive per origin: retry/redirect/conditional request
   *  ke host yang sama memakai ulang koneksi TCP+TLS yang ada. */
  agents: Map<string, http.Agent>
}

export function createFetchState(): FetchState {
  return { jar: new Map(), lastByOrigin: new Map(), chainByOrigin: new Map(), validators: new Map(), agents: new Map() }
}

export interface WebfetchOptions {
  url: string
  /**
   * Hanya GET. POST (dan method lain) ditolak mentah-mentah:
   * retry pada request yang mengubah state bisa menggandakan aksi
   * (mis. order trading) — aturan yang sama dengan myhttp
   * (retry POST default mati di sana, di sini dilarang total).
   */
  method?: string
  format?: "markdown" | "text" | "html"
  timeoutMs?: number
  attemptTimeoutMs?: number
  retries?: number
  baseDelayMs?: number
  minIntervalMs?: number
  maxRedirects?: number
  maxBytes?: number
  userAgent?: string
  headers?: Record<string, string>
  signal?: AbortSignal
}

export interface WebfetchResult {
  status: number
  url: string
  headers: Record<string, string>
  contentType: string
  text: string
  truncated: boolean
  attempts: number
  redirects: number
  /** total durasi fetch termasuk retry/backoff/rate-limit (ms) */
  durationMs: number
  /** durasi request tiap attempt saja, tanpa jeda backoff/rate-limit (ms) */
  attemptMs: number[]
  /** true bila body dilayani dari cache validator sesi ini (respons 304) */
  cached?: boolean
  /** Sumber ekstraksi konten utama (article/main/block/full) — hanya
   *  untuk respons HTML pada format markdown/text. */
  extractionSource?: ExtractionSource
  /** Panjang konten hasil ekstraksi (char HTML) vs halaman penuh —
   *  sinyal terukur untuk memutuskan perlu-tidaknya ekstraktor penuh. */
  extractionChars?: number
  fullChars?: number
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const RETRYABLE_STATUS = new Set([429, 502, 503, 504])

function decodeBody(body: Buffer, contentType: string): string {
  const m = contentType.match(/charset=([^;]+)/i)
  const label = m?.[1]?.trim().replace(/["']/g, "")
  try {
    if (label) return new TextDecoder(label).decode(body)
  } catch {}
  return new TextDecoder("utf-8").decode(body)
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCodePoint(parseInt(n, 16)))
}

/** Teks polos kasar untuk mengukur substansi sebuah fragmen HTML. */
function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
}

/**
 * Buang elemen tersembunyi dari markup sebelum pemilihan konten:
 * atribut `hidden`, `aria-hidden="true"`, atau style
 * `display:none`/`visibility:hidden`. Pasangan tag utuh dibuang;
 * elemen void tak berpasangan dilewati (hilang sendiri di konversi).
 */
function stripHiddenElements(html: string): string {
  return html.replace(/<(\w+)\b[^>]*(?:\saria-hidden\s*=\s*["']true["']|\sstyle\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden)|\shidden(?:\s|=|>))[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
}

export type ExtractionSource = "article" | "main" | "block" | "full"

export interface ExtractionResult {
  content: string
  source: ExtractionSource
}

/**
 * Pilih konten utama dengan pelebaran bertahap: semua <article>
 * substansial (>= 120 karakter teks), lalu <main>, lalu blok
 * <section>/<div> terbesar yang substansial, terakhir seluruh
 * (halaman terbersih-dari-elemen-tersembunyi). Kegagalan memanen
 * kandidat tidak pernah menghilangkan konten di bawah ambang —
 * fallback utuh adalah jaring pengamannya.
 */
export function extractMainHtml(html: string): ExtractionResult {
  const clean = stripHiddenElements(html)
  const pick = (re: RegExp, source: ExtractionSource): ExtractionResult | null => {
    const joined = [...clean.matchAll(re)].map((m) => m[1]).join("\n")
    return joined && stripTags(joined).length >= 120 ? { content: joined, source } : null
  }
  const fromArticle = pick(/<article\b[^>]*>([\s\S]*?)<\/article\s*>/gi, "article")
  if (fromArticle) return fromArticle
  const fromMain = pick(/<main\b[^>]*>([\s\S]*?)<\/main\s*>/gi, "main")
  if (fromMain) return fromMain
  let best: { content: string; chars: number } | null = null
  for (const m of clean.matchAll(/<(?:section|div)\b[^>]*>([\s\S]*?)<\/(?:section|div)\s*>/gi)) {
    const chars = stripTags(m[1]).length
    if (chars >= 120 && (!best || chars > best.chars)) best = { content: m[1], chars }
  }
  if (best) return { content: best.content, source: "block" }
  return { content: clean, source: "full" }
}

/**
 * Konversi HTML ke markdown teks dengan ekstraksi konten utama.
 * Bukan pengganti Readability penuh, tetapi boilerplate
 * (nav/header/footer/aside/form/svg) dibuang sebelum konversi.
 */
export function htmlToMarkdown(html: string, extracted?: ExtractionResult): string {
  const ex = extracted ?? extractMainHtml(html)
  const scoped = ex.content
  let s = scoped
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, "")
    .replace(/<(nav|aside|form|svg|video|picture|figure)[\s\S]*?<\/\1>/gi, "")
  // header/footer hanya boilerplate di dokumen utuh; di dalam article
  // header adalah tempat judul artikel, jadi pertahankan di jalur scoped.
  if (ex.source === "full") {
    s = s.replace(/<(header|footer)[\s\S]*?<\/\1>/gi, "")
  }
  s = s
    .replace(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, text) => {
      const t = text.replace(/<[^>]+>/g, "").trim()
      return t ? `[${t}](${href})` : href
    })
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, text) => `\n${"#".repeat(Number(lvl))} ${text.replace(/<[^>]+>/g, "").trim()}\n`)
    .replace(/<strong\b[^>]*>([\s\S]*?)<\/strong>|<b\b[^>]*>([\s\S]*?)<\/b>/gi, (_m, a, b) => `**${a ?? b}**`)
    .replace(/<em\b[^>]*>([\s\S]*?)<\/em>|<i\b[^>]*>([\s\S]*?)<\/i>/gi, (_m, a, b) => `*${a ?? b}*`)
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, t) => `\`${String(t).replace(/<[^>]+>/g, "")}\``)
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|section|article|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
  s = decodeEntities(s)
  return s
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

interface RawResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
  truncated: boolean
}

/** Dekode content-encoding (gzip/deflate/br) dari body yang terkumpul.
 *  Cap diterapkan lagi sesudah dekode: payload terkompresi kecil bisa
 *  mekar jauh melewati maxBytes (zip-bomb kecil-kecilan ditolak di sini). */
function decodeContentEncoding(body: Buffer, encoding: string | string[] | undefined, maxBytes: number): { body: Buffer; truncated: boolean } {
  const enc = String(encoding ?? "").toLowerCase()
  let out = body
  try {
    if (enc.includes("gzip")) out = zlib.gunzipSync(body)
    else if (enc.includes("br")) out = zlib.brotliDecompressSync(body)
    else if (enc.includes("deflate")) {
      try {
        out = zlib.inflateSync(body)
      } catch {
        out = zlib.inflateRawSync(body)
      }
    } else {
      return { body, truncated: false }
    }
  } catch {
    return { body, truncated: false }
  }
  if (out.length > maxBytes) return { body: out.subarray(0, maxBytes), truncated: true }
  return { body: out, truncated: false }
}

async function rawRequestOnce(
  target: URL,
  opts: {
    attemptTimeoutMs: number
    maxBytes: number
    userAgent: string
    extraHeaders: Record<string, string>
    signal?: AbortSignal
    agent?: http.Agent
  },
): Promise<RawResponse> {
  const isHttps = target.protocol === "https:"
  const headers: Record<string, string> = {
    host: target.host,
    "user-agent": opts.userAgent,
    accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5",
    "accept-encoding": "gzip, deflate, br",
    ...opts.extraHeaders,
  }
  const reqOpts: https.RequestOptions = {
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port ? Number(target.port) : isHttps ? 443 : 80,
    path: `${target.pathname}${target.search}`,
    method: "GET",
    headers,
    agent: opts.agent ?? false,
    timeout: opts.attemptTimeoutMs,
  }
  return await new Promise<RawResponse>((resolve, reject) => {
    let settled = false
    const fail = (err: Error) => {
      if (!settled) {
        settled = true
        reject(err)
      }
    }
    const onAbort = () => {
      try {
        req.destroy(new Error("dibatalkan"))
      } catch {}
    }
    const req = (isHttps ? https.request(reqOpts) : http.request(reqOpts)) as http.ClientRequest
    if (opts.signal?.aborted) {
      fail(new Error("dibatalkan"))
      return
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true })
    req.setTimeout(opts.attemptTimeoutMs, () => req.destroy(new Error(`attempt timeout ${opts.attemptTimeoutMs}ms`)))
    req.on("error", (err) => {
      opts.signal?.removeEventListener("abort", onAbort)
      fail(err as Error)
    })
    req.on("response", (res: http.IncomingMessage) => {
      const chunks: Buffer[] = []
      let total = 0
      let truncated = false
      res.on("data", (d: Buffer) => {
        total += d.length
        if (total > opts.maxBytes) {
          truncated = true
          const keep = d.subarray(0, Math.max(0, opts.maxBytes - (total - d.length)))
          if (keep.length) chunks.push(keep)
          req.destroy()
          return
        }
        chunks.push(d)
      })
      const done = () => {
        if (settled) return
        settled = true
        opts.signal?.removeEventListener("abort", onAbort)
        const decoded = decodeContentEncoding(Buffer.concat(chunks), res.headers["content-encoding"], opts.maxBytes)
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: decoded.body, truncated: truncated || decoded.truncated })
      }
      res.on("end", done)
      res.on("close", done)
      res.on("error", (err) => {
        opts.signal?.removeEventListener("abort", onAbort)
        fail(err as Error)
      })
    })
    req.end()
  })
}

async function withRateLimit<T>(state: FetchState, origin: string, minIntervalMs: number, fn: () => Promise<T>): Promise<T> {
  const prev = state.chainByOrigin.get(origin) ?? Promise.resolve()
  const run = prev.then(async () => {
    if (minIntervalMs > 0) {
      const last = state.lastByOrigin.get(origin) ?? 0
      const wait = last + minIntervalMs - Date.now()
      if (wait > 0) await sleep(wait)
    }
    state.lastByOrigin.set(origin, Date.now())
    return fn()
  })
  state.chainByOrigin.set(origin, run.catch(() => {}))
  return run
}

export async function optimizedFetch(state: FetchState, opts: WebfetchOptions): Promise<WebfetchResult> {
  let current: URL
  try {
    current = new URL(opts.url)
  } catch {
    throw new Error(`URL tidak valid: ${opts.url}`)
  }
  if (opts.method !== undefined && opts.method.toUpperCase() !== "GET") {
    throw new Error("builder_webfetch hanya GET: POST tidak pernah di-retry (rawan duplikasi aksi)")
  }
  if (current.protocol !== "http:" && current.protocol !== "https:") throw new Error("hanya URL http/https yang didukung")
  if (current.username || current.password) throw new Error("URL berkredensial tidak didukung")
  const totalTimeout = Math.min(120000, Math.max(1000, opts.timeoutMs ?? 30000))
  const deadline = Date.now() + totalTimeout
  const startedAt = Date.now()
  const attemptTimes: number[] = []
  let attemptElapsed = 0
  const withTiming = (err: Error): Error =>
    Object.assign(err, { durationMs: Date.now() - startedAt, attemptMs: [...attemptTimes] })
  const maxRetries = Math.min(5, Math.max(0, Math.round(opts.retries ?? 2)))
  const baseDelay = Math.min(10000, Math.max(0, opts.baseDelayMs ?? 500))
  const maxRedirects = Math.min(10, Math.max(0, Math.round(opts.maxRedirects ?? 5)))
  const maxBytes = Math.min(2000000, Math.max(1024, opts.maxBytes ?? 200000))
  const format = opts.format ?? "markdown"
  const userAgent = opts.userAgent?.trim() || "builder-webfetch/1.0"
  // Agent keep-alive per origin (dibuat sekali per sesi, dipakai ulang
  // antar-attempt/redirect/conditional request ke host yang sama).
  const agentFor = (u: URL): http.Agent => {
    const key = `${u.protocol}//${u.hostname}:${u.port || (u.protocol === "https:" ? 443 : 80)}`
    let ag = state.agents.get(key)
    if (!ag) {
      if (state.agents.size >= 50) {
        for (const old of state.agents.values()) old.destroy()
        state.agents.clear()
      }
      ag =
        u.protocol === "https:"
          ? new https.Agent({ keepAlive: true, maxSockets: 4, timeout: 30000 })
          : new http.Agent({ keepAlive: true, maxSockets: 4, timeout: 30000 })
      state.agents.set(key, ag)
    }
    return ag
  }

  let attempts = 0
  let redirects = 0
  let lastError: Error | undefined

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (opts.signal?.aborted) throw withTiming(new Error("dibatalkan"))
    if (Date.now() >= deadline) throw withTiming(new Error(`timeout total ${totalTimeout}ms`))
    attempts++
    attemptElapsed = 0
    try {
      let url = new URL(current.href)
      let redirectCount = 0
      for (;;) {
        if (Date.now() >= deadline) throw new Error(`timeout total ${totalTimeout}ms`)
        const headers: Record<string, string> = { ...(opts.headers ?? {}) }
        const jarForHost = state.jar.get(url.hostname)
        if (jarForHost && jarForHost.size) {
          headers.cookie = [...jarForHost.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
        }
        // Conditional request dari cache validator sesi ini (kecuali
        // pemanggil sudah memasang headernya sendiri).
        const cachedForUrl = state.validators.get(url.href)
        const hasHeader = (name: string) => Object.keys(headers).some((k) => k.toLowerCase() === name)
        if (cachedForUrl?.etag && !hasHeader("if-none-match")) headers["if-none-match"] = cachedForUrl.etag
        if (cachedForUrl?.lastModified && !hasHeader("if-modified-since")) headers["if-modified-since"] = cachedForUrl.lastModified
        const remaining = deadline - Date.now()
        const attemptTimeout = Math.min(opts.attemptTimeoutMs && opts.attemptTimeoutMs > 0 ? opts.attemptTimeoutMs : remaining, remaining)
        let resp = await withRateLimit(state, url.origin, Math.max(0, opts.minIntervalMs ?? 0), async () => {
          const reqStartedAt = Date.now()
          try {
            return await rawRequestOnce(url, {
              attemptTimeoutMs: Math.max(1, attemptTimeout),
              maxBytes,
              userAgent,
              extraHeaders: headers,
              signal: opts.signal,
              agent: agentFor(url),
            })
          } finally {
            attemptElapsed += Date.now() - reqStartedAt
          }
        })
        // Cache validator sesi: 304 dilayani dari body tersimpan;
        // respons 200 utuh dengan validator disimpan untuk conditional
        // request berikutnya (bounded 200 entri, tertua dibuang).
        let servedFromCache = false
        if (resp.status === 304 && cachedForUrl) {
          resp = {
            status: cachedForUrl.status,
            headers: { ...resp.headers, "content-type": cachedForUrl.contentType },
            body: cachedForUrl.body,
            truncated: false,
          }
          servedFromCache = true
        } else if (resp.status === 200 && !resp.truncated) {
          const etag = resp.headers.etag
          const lastModified = resp.headers["last-modified"]
          if (typeof etag === "string" || typeof lastModified === "string") {
            if (state.validators.size >= 200) {
              const oldest = state.validators.keys().next().value
              if (oldest) state.validators.delete(oldest)
            }
            state.validators.set(url.href, {
              ...(typeof etag === "string" ? { etag } : {}),
              ...(typeof lastModified === "string" ? { lastModified } : {}),
              body: resp.body,
              contentType: String(resp.headers["content-type"] ?? ""),
              status: resp.status,
            })
          }
        }
        // Simpan cookie dari respons untuk request berikutnya (jar sesi).
        const setCookies = resp.headers["set-cookie"]
        if (setCookies?.length) {
          if (!state.jar.has(url.hostname)) state.jar.set(url.hostname, new Map())
          const jar = state.jar.get(url.hostname)!
          for (const sc of setCookies) {
            const pair = sc.split(";")[0]
            const eq = pair.indexOf("=")
            if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
          }
        }
        const location = resp.headers.location
        if ([301, 302, 303, 307, 308].includes(resp.status) && location && redirectCount < maxRedirects) {
          const next = new URL(location, url)
          if (next.protocol !== "http:" && next.protocol !== "https:") throw new Error(`redirect ke protokol tidak didukung: ${next.protocol}`)
          if (next.username || next.password) throw new Error("redirect berkredensial tidak didukung")
          url = next
          redirectCount++
          redirects++
          continue
        }
        if (RETRYABLE_STATUS.has(resp.status) && attempt < maxRetries) {
          const retryAfter = resp.headers["retry-after"]
          const raMs = retryAfter ? (Number.isFinite(Number(retryAfter)) ? Number(retryAfter) * 1000 : Math.max(0, Date.parse(retryAfter) - Date.now())) : 0
          const backoff = Math.min(10000, Math.max(raMs, baseDelay * 2 ** attempt) + Math.floor(Math.random() * 250))
          if (Date.now() + backoff >= deadline) throw new Error(`timeout total ${totalTimeout}ms`)
          await sleep(backoff)
          break
        }
        const contentType = String(resp.headers["content-type"] ?? "")
        const rawText = decodeBody(resp.body, contentType)
        let extraction: ExtractionResult | undefined
        let text: string
        if (format === "html" || !/html/i.test(contentType)) {
          text = rawText
        } else {
          extraction = extractMainHtml(rawText)
          const md = htmlToMarkdown(rawText, extraction)
          text = format === "markdown" ? md : md.replace(/[#>*`]/g, "")
        }
        const outHeaders: Record<string, string> = {}
        for (const k of ["content-type", "content-length", "date", "server", "cache-control", "etag", "last-modified"]) {
          const v = resp.headers[k]
          if (typeof v === "string") outHeaders[k] = v
        }
        // Cap output akhir ke maxBytes panggilan ini. Jalur cache 304
        // me-replay body utuh yang disimpan di bawah cap panggilan
        // sebelumnya yang lebih besar — tanpa ini maxBytes kecil
        // pada panggilan cache diabaikan (bug teramati 1 Jan 2027
        // pada aturdompet.my.id: maxBytes 4096 mengembalikan 71rb
        // char utuh dengan truncated:false).
        let outText = text
        let outTruncated = resp.truncated
        if (outText.length > maxBytes) {
          outText = outText.slice(0, maxBytes)
          outTruncated = true
        }
        return {
          status: resp.status,
          url: url.href,
          headers: outHeaders,
          contentType,
          text: outText,
          truncated: outTruncated,
          attempts,
          redirects,
          durationMs: Date.now() - startedAt,
          attemptMs: [...attemptTimes, attemptElapsed],
          ...(servedFromCache ? { cached: true } : {}),
          ...(extraction
            ? { extractionSource: extraction.source, extractionChars: extraction.content.length, fullChars: rawText.length }
            : {}),
        }
      }
      attemptTimes.push(attemptElapsed)
    } catch (err) {
      lastError = err as Error
      attemptTimes.push(attemptElapsed)
      if (opts.signal?.aborted) throw withTiming(lastError)
      if (attempt >= maxRetries) break
      const backoff = Math.min(10000, baseDelay * 2 ** attempt + Math.floor(Math.random() * 250))
      if (Date.now() + backoff >= deadline) break
      await sleep(backoff)
    }
  }
  throw withTiming(lastError ?? new Error("fetch gagal"))
}
