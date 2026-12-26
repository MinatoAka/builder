import { runInBrowser, type CdpNetworkEntry } from "./cdp.ts"
import { fetchWithTimeout } from "./http.ts"

// Audit keamanan runtime: aplikasi web yang SEDANG HIDUP di browser
// headless diperiksa perilakunya — header respons aktual, cookie yang
// benar-benar disetel, dan resource yang benar-benar dimuat. Ini
// melengkapi audit_web_security statis/remote (fetch) yang hanya
// membaca markup; di sini browser menegakkan dan memuat seperti
// pengguna sungguhan. Nilai cookie tidak pernah dibaca/dipertahankan.

export interface RuntimeSecurityIssue {
  type: string
  severity: "high" | "medium" | "low"
  url?: string
  message: string
  [key: string]: unknown
}

export interface RuntimeSecurityResult {
  ok: boolean
  target: string
  issues: RuntimeSecurityIssue[]
  headers_checked: string[]
  requests: number
  scripts: number
  truncated?: boolean
  error?: string
}

const MAX_ISSUES = 50

const isLocalHost = (hostname: string): boolean =>
  hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]" || hostname.endsWith(".local")

function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return ""
  }
}

export function parseSetCookieAttrs(raw: string): Array<{ name: string; attrs: Record<string, string | true> }> {
  if (!raw) return []
  return raw
    .split(/,(?=\s*[^;,=\s]+=)/g)
    .map((part) => {
      const segments = part.split(";").map((s) => s.trim()).filter(Boolean)
      const first = segments[0] ?? ""
      const eq = first.indexOf("=")
      const name = (eq >= 0 ? first.slice(0, eq) : first).trim()
      if (!name) return null
      const attrs: Record<string, string | true> = {}
      for (const seg of segments.slice(1)) {
        const i = seg.indexOf("=")
        if (i >= 0) attrs[seg.slice(0, i).trim().toLowerCase()] = seg.slice(i + 1).trim()
        else attrs[seg.toLowerCase()] = true
      }
      return { name, attrs }
    })
    .filter((x): x is { name: string; attrs: Record<string, string | true> } => x !== null)
}

export function analyzeRuntimeHeaders(url: string, headers: Record<string, string>): RuntimeSecurityIssue[] {
  const issues: RuntimeSecurityIssue[] = []
  let hostname = ""
  let protocol = ""
  try {
    const u = new URL(url)
    hostname = u.hostname
    protocol = u.protocol
  } catch {}
  const local = isLocalHost(hostname)
  const https = protocol === "https:"
  const get = (name: string) => headers[name.toLowerCase()] ?? ""
  const csp = get("content-security-policy")
  const cspReport = get("content-security-policy-report-only")
  if (https && !local) {
    if (!csp && !cspReport) {
      issues.push({ type: "missing_csp", severity: "medium", url, message: "respons HTTPS tanpa CSP (header maupun report-only)" })
    } else if (!csp && cspReport) {
      issues.push({ type: "csp_report_only", severity: "low", url, message: "CSP hanya report-only — tidak menegakkan apa pun" })
    }
    const hsts = get("strict-transport-security")
    if (!hsts) {
      issues.push({ type: "missing_hsts", severity: "medium", url, message: "respons HTTPS tanpa Strict-Transport-Security" })
    } else if (!/max-age\s*=\s*(\d+)/i.test(hsts)) {
      issues.push({ type: "hsts_weak", severity: "low", url, message: "HSTS tanpa max-age yang terbaca" })
    }
  }
  const nosniff = get("x-content-type-options").toLowerCase()
  if (!local && nosniff !== "nosniff") {
    issues.push({ type: "missing_nosniff", severity: "low", url, message: "X-Content-Type-Options bukan nosniff" })
  }
  const frame = get("x-frame-options").toLowerCase()
  const frameAncestors = csp.includes("frame-ancestors")
  if (!local && !frame && !frameAncestors) {
    issues.push({ type: "clickjacking_surface", severity: "low", url, message: "tidak ada X-Frame-Options maupun frame-ancestors" })
  }
  return issues
}

export function analyzeRuntimeCookies(
  url: string,
  setCookieAttrs: string[],
): RuntimeSecurityIssue[] {
  const issues: RuntimeSecurityIssue[] = []
  let protocol = ""
  let hostname = ""
  try {
    const u = new URL(url)
    protocol = u.protocol
    hostname = u.hostname
  } catch {}
  if (protocol !== "https:" || isLocalHost(hostname)) return issues
  for (const raw of setCookieAttrs) {
    for (const cookie of parseSetCookieAttrs(raw)) {
      if (!("secure" in cookie.attrs)) {
        issues.push({ type: "cookie_no_secure", severity: "medium", url, message: `cookie ${cookie.name} disetel di HTTPS tanpa atribut Secure` })
      }
      if (!("httponly" in cookie.attrs)) {
        issues.push({ type: "cookie_no_httponly", severity: "low", url, message: `cookie ${cookie.name} tanpa HttpOnly (terbaca JavaScript)` })
      }
      const sameSite = typeof cookie.attrs["samesite"] === "string" ? String(cookie.attrs["samesite"]).toLowerCase() : ""
      if (!sameSite) {
        issues.push({ type: "cookie_no_samesite", severity: "low", url, message: `cookie ${cookie.name} tanpa SameSite` })
      }
    }
  }
  return issues
}

export function analyzeRuntimeRequests(
  targetUrl: string,
  entries: CdpNetworkEntry[],
): { issues: RuntimeSecurityIssue[]; requests: number; scripts: number } {
  const issues: RuntimeSecurityIssue[] = []
  const targetOrigin = originOf(targetUrl)
  let scripts = 0
  const targetProtocol = (() => {
    try {
      return new URL(targetUrl).protocol
    } catch {
      return ""
    }
  })()
  for (const e of entries) {
    if (e.type === "Script" || e.resourceType === "Script") scripts++
    if (targetProtocol === "https:" && e.url.startsWith("http://")) {
      issues.push({ type: "mixed_content", severity: "high", url: e.url, message: "resource http:// dimuat di halaman HTTPS (mixed content)" })
    }
    if ((e.type === "Script" || e.resourceType === "Script") && e.url.startsWith("http") && originOf(e.url) && originOf(e.url) !== targetOrigin) {
      issues.push({ type: "third_party_script", severity: "low", url: e.url, message: "script origin ketiga dimuat runtime (periksa SRI/kebutuhan)" })
    }
  }
  return { issues, requests: entries.length, scripts }
}

const RUNTIME_DOM_SCRIPT = `
(() => {
  const issues = [];
  let inlineScripts = 0;
  let inlineHandlers = 0;
  for (const s of document.querySelectorAll('script')) {
    if (!s.getAttribute('src') && (s.textContent || '').trim()) inlineScripts++;
    if (s.type && s.type.toLowerCase() !== 'text/javascript' && s.type.toLowerCase() !== 'module') continue;
  }
  for (const el of document.querySelectorAll('*')) {
    for (const attr of el.attributes || []) {
      if (/^on[a-z]+$/i.test(attr.name)) inlineHandlers++;
    }
  }
  const frameSrc = [...document.querySelectorAll('iframe')].map((f) => f.getAttribute('src') || '').filter(Boolean);
  return { inlineScripts, inlineHandlers, frameSrc };
})()
`

const SENSITIVE_PATH_PROBES: Array<{ path: string; type: string; severity: "high" | "medium"; message: string; test: (body: string) => boolean }> = [
  {
    path: "/.git/HEAD",
    type: "exposed_vcs",
    severity: "high",
    message: "HEAD git terekspos di webroot — seluruh riwayat repo bisa diunduh penyerang. Saran: blokir path titik di server dan jangan layani .git dari webroot",
    test: (b) => /^ref:\s*refs\//.test(b),
  },
  {
    path: "/.git/config",
    type: "exposed_vcs",
    severity: "high",
    message: "config git terekspos di webroot — remote/URL internal bocor. Saran: blokir path titik di server dan jangan layani .git dari webroot",
    test: (b) => /^\[remote\b/m.test(b) || /^\[core\]/m.test(b),
  },
  {
    path: "/.env",
    type: "exposed_env_file",
    severity: "high",
    message: "file .env terbaca dari web — kredensial aplikasi bocor. Saran: pindahkan .env di luar webroot, tambahkan ke deny rules server, dan rotasi secret yang sempat terekspos",
    test: (b) => /^\s*[\w.-]+\s*=\s*\S+/m.test(b),
  },
  {
    path: "/.env.local",
    type: "exposed_env_file",
    severity: "high",
    message: "file .env.local terbaca dari web — kredensial aplikasi bocor. Saran: pindahkan file env di luar webroot, tambahkan ke deny rules server, dan rotasi secret yang sempat terekspos",
    test: (b) => /^\s*[\w.-]+\s*=\s*\S+/m.test(b),
  },
  {
    path: "/actuator/env",
    type: "exposed_debug_endpoint",
    severity: "high",
    message: "endpoint actuator/env terbuka — properti aplikasi (termasuk secret) terekspos. Saran: batasi endpoint manajemen ke loopback/network internal dan nonaktifkan env endpoint di production",
    test: (b) => /propertySources|activeProfiles/.test(b),
  },
]

/**
 * Deteksi dini path sensitif yang terbuka dari webroot. Hanya origin
 * loopback yang boleh diprobe — origin jauh tidak pernah disentuh.
 * Setiap temuan membawa peringatan + saran perbaikan; tidak ada
 * perbaikan yang dieksekusi otomatis.
 */
export async function probeExposedPaths(origin: string, signal?: AbortSignal): Promise<RuntimeSecurityIssue[]> {
  let host = ""
  try {
    host = new URL(origin).hostname
  } catch {
    return []
  }
  if (!isLocalHost(host)) return []
  const issues: RuntimeSecurityIssue[] = []
  for (const probe of SENSITIVE_PATH_PROBES) {
    if (signal?.aborted) break
    try {
      const res = await fetchWithTimeout(origin + probe.path, 3000, { signal })
      if (!res.ok) continue
      const body = (await res.text()).slice(0, 8192)
      if (probe.test(body)) {
        issues.push({ type: probe.type, severity: probe.severity, url: origin + probe.path, message: probe.message })
      }
    } catch {}
  }
  return issues
}

export async function auditRuntimeSecurity(opts: {
  url: string
  width: number
  height: number
  colorScheme?: string
  timeoutMs: number
  browserPath?: string
  signal?: AbortSignal
}): Promise<RuntimeSecurityResult> {
  const base: RuntimeSecurityResult = {
    ok: false,
    target: opts.url,
    issues: [],
    headers_checked: [],
    requests: 0,
    scripts: 0,
  }
  const r = await runInBrowser({
    url: opts.url,
    width: opts.width,
    height: opts.height,
    colorScheme: opts.colorScheme,
    timeoutMs: opts.timeoutMs,
    browserPath: opts.browserPath,
    signal: opts.signal,
    expression: RUNTIME_DOM_SCRIPT,
    collectNetwork: true,
  })
  if (!r.ok) return { ...base, error: r.error }
  const issues: RuntimeSecurityIssue[] = []
  const seen = new Set<string>()
  const push = (issue: RuntimeSecurityIssue) => {
    const key = `${issue.type}|${issue.url ?? ""}|${issue.message}`
    if (seen.has(key) || issues.length >= MAX_ISSUES) return
    seen.add(key)
    issues.push(issue)
  }

  const entries = r.network ?? []
  const checked = new Set<string>()
  for (const e of entries) {
    for (const h of Object.keys(e.headers)) checked.add(h)
    if (e.status === 0) continue
    for (const issue of analyzeRuntimeHeaders(e.url, e.headers)) push(issue)
    for (const issue of analyzeRuntimeCookies(e.url, e.setCookieAttrs)) push(issue)
  }
  const req = analyzeRuntimeRequests(opts.url, entries)
  for (const issue of req.issues) push(issue)

  const dom = (r.value ?? {}) as { inlineScripts?: number; inlineHandlers?: number; frameSrc?: string[] }
  const inlineScripts = typeof dom.inlineScripts === "number" ? dom.inlineScripts : 0
  const inlineHandlers = typeof dom.inlineHandlers === "number" ? dom.inlineHandlers : 0
  if (inlineScripts > 0) {
    push({ type: "inline_script", severity: "low", message: `${inlineScripts} script inline di DOM runtime (CSP tanpa unsafe-inline akan memblokirnya)` })
  }
  if (inlineHandlers > 0) {
    push({ type: "inline_event_handler", severity: "medium", message: `${inlineHandlers} atribut handler inline (on*) di DOM runtime` })
  }
  for (const src of (dom.frameSrc ?? []).slice(0, 20)) {
    push({ type: "embedded_frame", severity: "low", url: src, message: "iframe tertanam dimuat runtime" })
  }

  const origin = originOf(opts.url)
  if (origin) {
    for (const issue of await probeExposedPaths(origin, opts.signal)) push(issue)
  }

  return {
    ok: true,
    target: opts.url,
    issues,
    headers_checked: [...checked].sort(),
    requests: req.requests,
    scripts: req.scripts,
    ...(issues.length >= MAX_ISSUES ? { truncated: true } : {}),
  }
}
