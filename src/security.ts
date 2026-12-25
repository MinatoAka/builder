import * as fs from "node:fs"
import * as path from "node:path"
import { EXCLUDED_DIRS } from "./files.ts"
import { resolveProjectDir, toPosixPath } from "./paths.ts"
import { fetchWithTimeout } from "./http.ts"

// Pemindaian statis untuk audit keamanan: secrets tertanam dan pola web
// berbahaya. Issue tidak pernah memuat nilai mentah yang dicurigai —
// hanya {file, line, type} agar token dan rahasia tidak ikut bocor ke log.

export interface ScanFile {
  abs: string
  rel: string
}

export type WalkResult =
  | { ok: true; files: ScanFile[]; truncated: boolean }
  | { ok: false; error: string }

const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".avif",
  ".pdf", ".zip", ".tar", ".gz", ".apk", ".aab", ".jar", ".so", ".dylib", ".dll",
  ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3", ".mp4", ".mov", ".wasm",
  ".db", ".sqlite", ".sqlite3", ".bin", ".dat", ".class", ".pyc",
])

const LOCK_FILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "go.sum",
  "cargo.lock",
  "poetry.lock",
  "composer.lock",
])

export function walkScanFiles(
  root: string,
  dirInput: string | undefined,
  opts: { extensions?: Set<string> | null; maxFiles?: number } = {},
): WalkResult {
  const resolved = resolveProjectDir(root, dirInput)
  if (!resolved.ok) return { ok: false, error: resolved.error }
  const rootAbs = path.resolve(root)
  const maxFiles = opts.maxFiles ?? 2000
  const exts = opts.extensions ?? null

  let stat: fs.Stats
  try {
    stat = fs.statSync(resolved.abs)
  } catch {
    return { ok: false, error: `tidak ditemukan: ${dirInput || "."}` }
  }

  const accept = (abs: string): boolean => {
    const base = path.basename(abs).toLowerCase()
    if (LOCK_FILES.has(base)) return false
    if (base.endsWith(".min.js") || base.endsWith(".min.css")) return false
    const ext = path.extname(base)
    if (BINARY_EXTS.has(ext)) return false
    if (exts && !exts.has(ext)) return false
    return true
  }

  if (stat.isFile()) {
    return accept(resolved.abs)
      ? { ok: true, files: [{ abs: resolved.abs, rel: toPosixPath(path.relative(rootAbs, resolved.abs)) }], truncated: false }
      : { ok: true, files: [], truncated: false }
  }
  if (!stat.isDirectory()) return { ok: false, error: `bukan direktori: ${dirInput}` }

  const files: ScanFile[] = []
  let truncated = false
  const walk = (dir: string): void => {
    if (truncated) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      if (truncated) return
      const abs = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (EXCLUDED_DIRS.has(e.name) || e.name.startsWith(".")) continue
        walk(abs)
      } else if (e.isFile()) {
        if (files.length >= maxFiles) {
          truncated = true
          return
        }
        if (accept(abs)) files.push({ abs, rel: toPosixPath(path.relative(rootAbs, abs)) })
      }
      // symlink (file/dir) dilewati alami oleh Dirent
    }
  }
  walk(resolved.abs)
  return { ok: true, files, truncated }
}

function readTextLines(abs: string, maxBytes = 1_000_000): string[] | undefined {
  try {
    if (fs.statSync(abs).size > maxBytes) return undefined
    return fs.readFileSync(abs, "utf8").split("\n")
  } catch {
    return undefined
  }
}

// --- audit_secrets ---------------------------------------------------------

export interface SecretIssue {
  file: string
  line: number
  type: string
}

const SECRET_PATTERNS: { type: string; regex: RegExp }[] = [
  { type: "private_key", regex: /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----/ },
  { type: "aws_access_key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { type: "github_token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b/ },
  { type: "openai_key", regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/ },
  { type: "google_api_key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { type: "slack_token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { type: "jwt", regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  { type: "db_url", regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/@]+:[^@\s/]+@/i },
]

const GENERIC_ASSIGNMENT =
  /(?<![A-Za-z0-9])(session[_-]?cookie|cookie|credential|private[_-]?key|encryption[_-]?key|signing[_-]?key|auth[_-]?key|api[_-]?key|apikey|client[_-]?secret|secret|password|passwd|pwd|access[_-]?token|auth[_-]?token|bearer|token)\b\s*[:=]\s*(?:"([^"]*)"|'([^']*)')/i

const GENERIC_UNQUOTED =
  /(?<![A-Za-z0-9])(session[_-]?cookie|cookie|credential|private[_-]?key|encryption[_-]?key|signing[_-]?key|auth[_-]?key|api[_-]?key|apikey|client[_-]?secret|secret|password|passwd|pwd|access[_-]?token|auth[_-]?token|bearer|token)\b\s*[:=]\s*([^\s;,\]]+)/i

const PLACEHOLDER_HINTS = [
  "your-",
  "your_",
  "example",
  "sample",
  "dummy",
  "placeholder",
  "changeme",
  "change-me",
  "xxx",
  "***",
  "${",
  "process.env",
  "os.environ",
  "getenv",
  "lookupenv",
  "env::var",
  "$_env",
  "{{",
  "…",
  "‹",
  "environ[",
  "vault:",
  "<",
  "todo",
]

function looksLikePlaceholder(value: string): boolean {
  const v = value.trim()
  if (v.length < 8) return true
  const lower = v.toLowerCase()
  if (PLACEHOLDER_HINTS.some((h) => lower.includes(h))) return true
  if (/^(.)\1+$/.test(v)) return true
  if (v === "password" || v === "test" || v === "secret") return true
  // Nilai terpotong elipsis ("abcd1234...") adalah tampilan, bukan kredensial utuh.
  if (v.endsWith("...")) return true
  // String yang bentuknya nama variabel env kredensial ("MY_API_KEY")
  // adalah referensi nama, bukan nilai — pola dari scanner rahasia RAE.
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(v) && /(KEY|TOKEN|SECRET|PASSWORD|COOKIE|CREDENTIAL|AUTH)/.test(v)) return true
  return false
}

function genericSecretType(keyword: string): string {
  const k = keyword.toLowerCase()
  if (k.includes("password") || k === "passwd" || k === "pwd") return "password"
  if (k.includes("cookie") || k.includes("credential")) return "credential"
  if (k.includes("token") || k === "bearer") return "token"
  if (k.includes("secret")) return "secret"
  return "api_key"
}

export function scanSecrets(root: string, dirInput?: string): { issues: SecretIssue[]; truncated: boolean; error?: string } {
  const walked = walkScanFiles(root, dirInput)
  if (!walked.ok) return { issues: [], truncated: false, error: walked.error }

  const issues: SecretIssue[] = []
  const seen = new Set<string>()
  let truncated = walked.truncated
  const push = (file: string, line: number, type: string) => {
    const key = `${file}:${line}:${type}`
    if (seen.has(key)) return
    seen.add(key)
    if (issues.length >= 50) {
      truncated = true
      return
    }
    issues.push({ file, line, type })
  }

  for (const f of walked.files) {
    const lines = readTextLines(f.abs)
    if (!lines) continue
    lines.forEach((lineText, idx) => {
      const line = idx + 1
      for (const p of SECRET_PATTERNS) {
        if (p.regex.test(lineText)) push(f.rel, line, p.type)
      }
      const m = lineText.match(GENERIC_ASSIGNMENT)
      if (m) {
        const value = m[2] ?? m[3] ?? ""
        if (!looksLikePlaceholder(value)) push(f.rel, line, genericSecretType(m[1]))
      } else {
        const u = lineText.match(GENERIC_UNQUOTED)
        if (u) {
          const value = u[2]
          const base = path.basename(f.rel).toLowerCase()
          const envLike = base.startsWith(".env")
          const longMixed = value.length >= 16 && /[A-Za-z]/.test(value) && /\d/.test(value)
          if ((envLike || longMixed) && !looksLikePlaceholder(value)) {
            push(f.rel, line, genericSecretType(u[1]))
          }
        }
      }
    })
    if (truncated && issues.length >= 50) break
  }
  return { issues, truncated }
}

// --- audit_slop --------------------------------------------------------------
// Penanda visual "AI slop" yang paling khas dan terukur dari teks:
// gradien ungu-biru generik, glassmorphism di mana-mana, emoji sebagai
// ikon, dan copy placeholder kosong. Daftar periksa desain (severity
// rendah–sedang), bukan vonis selera — produk yang sengaja memakai
// gaya itu boleh mengabaikannya.

export interface SlopIssue {
  file: string
  line: number
  type: string
  severity: "low" | "medium"
}

const SLOP_PATTERNS: { type: string; severity: "low" | "medium"; regex: RegExp }[] = [
  {
    type: "purple_blue_gradient",
    severity: "medium",
    regex: /linear-gradient\([^)]*(purple|violet|indigo|fuchsia|#667eea|#764ba2|#8b5cf6|#7c3aed|#6366f1)/i,
  },
  {
    type: "purple_blue_gradient",
    severity: "medium",
    regex: /bg-gradient-to-\w+[^"']*\b(from|to|via)-(purple|violet|indigo|fuchsia|blue)-\d+/,
  },
  { type: "emoji_icon", severity: "low", regex: /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u },
  { type: "placeholder_copy", severity: "medium", regex: /\b(lorem ipsum|your text here|feature one|placeholder text|coming soon)\b/i },
  {
    type: "generic_ai_copy",
    severity: "low",
    regex: /\b(seamless experience|elevate your|unlock the power|supercharge your|game-changing|revolutionize your|effortless experience)\b/i,
  },
  // Adopsi katalog anti-slop (slop-detect-mcp, Honello, anti-slop-library,
  // panduan frontend-design Anthropic): font default AI sebagai font
  // utama adalah tanda konvergensi terkuat; Space Grotesk/Geist kini
  // juga sudah jadi default berikutnya yang dikritik panduan terbaru.
  {
    type: "default_ai_font",
    severity: "low",
    regex: /(font-family|fontFamily|--font[\w-]*)\s*[:=]\s*['"]?[^'";]*\b(Inter|Roboto|Arial|Space Grotesk|Geist|system-ui)\b|next\/font\/google[^)]*\b(Inter|Space_Grotesk)\b/i,
  },
  {
    type: "gradient_text",
    severity: "medium",
    regex: /(background-clip\s*:\s*text|-webkit-background-clip\s*:\s*text|\bbg-clip-text\b)/i,
  },
  {
    type: "decorative_blur_blob",
    severity: "low",
    regex: /\bblur-(2xl|3xl)\b[^"']*rounded-full|rounded-full[^"']*\bblur-(2xl|3xl)\b|filter\s*:\s*blur\((?:[2-9]\d|[1-9]\d{2,})px\)/i,
  },
  {
    type: "generic_ai_copy",
    severity: "low",
    regex: /\b(transform your|ai-powered|get started free|next-gen(?:eration)?|unleash your|seamless\b)/i,
  },
]

const SLOP_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".vue", ".svelte", ".html", ".htm", ".css", ".scss"])

export function scanSlop(root: string, dirInput?: string): { issues: SlopIssue[]; truncated: boolean; error?: string } {
  const walked = walkScanFiles(root, dirInput, { extensions: SLOP_EXTS })
  if (!walked.ok) return { issues: [], truncated: false, error: walked.error }

  const issues: SlopIssue[] = []
  const seen = new Set<string>()
  let truncated = walked.truncated
  const push = (file: string, line: number, type: string, severity: "low" | "medium") => {
    const key = `${file}:${line}:${type}`
    if (seen.has(key)) return
    seen.add(key)
    if (issues.length >= 50) {
      truncated = true
      return
    }
    issues.push({ file, line, type, severity })
  }

  for (const f of walked.files) {
    const lines = readTextLines(f.abs)
    if (!lines) continue
    let glassCount = 0
    let glassFirstLine = 0
    let radiusCount = 0
    let radiusFirstLine = 0
    const cardClasses = new Map<string, { count: number; line: number }>()
    lines.forEach((lineText, idx) => {
      const line = idx + 1
      if (/backdrop-filter|backdrop-blur/.test(lineText)) {
        glassCount++
        if (glassFirstLine === 0) glassFirstLine = line
      }
      if (/rounded-(2xl|3xl|full|\[)|border-radius\s*:\s*(1[6-9]|[2-9]\d)px/i.test(lineText)) {
        radiusCount++
        if (radiusFirstLine === 0) radiusFirstLine = line
      }
      for (const m of lineText.matchAll(/(?:className|class)\s*=\s*"([^"]{20,})"/g)) {
        const cls = m[1].trim().replace(/\s+/g, " ")
        if (!cls.includes("rounded")) continue
        const cur = cardClasses.get(cls) ?? { count: 0, line }
        cur.count++
        cardClasses.set(cls, cur)
      }
      for (const p of SLOP_PATTERNS) {
        if (p.regex.test(lineText)) push(f.rel, line, p.type, p.severity)
      }
    })
    // Glassmorphism sekali-dua adalah pilihan; empat lebih adalah gaya default.
    if (glassCount >= 4) push(f.rel, glassFirstLine, "glassmorphism_heavy", "low")
    // Radius besar di mana-mana dan grid kartu yang identik-ada-duanya
    // adalah tanda template generik (katalog anti-slop), bukan vonis.
    if (radiusCount >= 6) push(f.rel, radiusFirstLine, "uniform_radius", "low")
    for (const [, v] of cardClasses) {
      if (v.count >= 3) {
        push(f.rel, v.line, "identical_card_grid", "low")
        break
      }
    }
    if (truncated && issues.length >= 50) break
  }
  return { issues, truncated }
}

// --- audit_web_security ------------------------------------------------------

export interface WebSecurityIssue {
  type: string
  file: string
  line: number
  severity: string
}

const WEB_PATTERNS: { type: string; severity: string; regex: RegExp }[] = [
  { type: "eval_risk", severity: "high", regex: /\beval\s*\(/ },
  { type: "xss_risk", severity: "high", regex: /\.innerHTML\s*=(?!=)/ },
  { type: "xss_risk", severity: "high", regex: /\.outerHTML\s*=(?!=)|\binsertAdjacentHTML\s*\(|\bdocument\.write\s*\(/ },
  { type: "xss_risk", severity: "medium", regex: /dangerouslySetInnerHTML/ },
  { type: "xss_risk", severity: "high", regex: /\bv-html\s*=/ },
  { type: "xss_risk", severity: "medium", regex: /new\s+Function\s*\(/ },
  {
    type: "insecure_http",
    severity: "medium",
    regex: /["'`](?:https?:\/\/)?http:\/\/(?!localhost\b|127\.0\.0\.1\b|\[::1\]|www\.w3\.org\/2000\/|www\.w3\.org\/1999\/)[^"'`\s]+["'`]/i,
  },
]

const WEB_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".vue", ".html", ".htm"])

function scanWebLines(
  lines: string[],
  file: string,
  issues: WebSecurityIssue[],
  seen: Set<string>,
): void {
  lines.forEach((lineText, idx) => {
    for (const p of WEB_PATTERNS) {
      if (!p.regex.test(lineText)) continue
      const key = `${file}:${idx + 1}:${p.type}`
      if (seen.has(key)) continue
      seen.add(key)
      if (issues.length < 50) issues.push({ type: p.type, file, line: idx + 1, severity: p.severity })
    }
  })
}

function findMetaCsp(html: string): { found: boolean; empty: boolean } {
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0]
    if (!/http-equiv\s*=\s*["']content-security-policy["']/i.test(tag)) continue
    const content = tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i)
    return { found: true, empty: !content || !content[1].trim() }
  }
  return { found: false, empty: false }
}

export function scanWebSecurityStatic(
  root: string,
  dirInput?: string,
): { issues: WebSecurityIssue[]; error?: string } {
  const walked = walkScanFiles(root, dirInput, { extensions: WEB_EXTS })
  if (!walked.ok) return { issues: [], error: walked.error }
  const issues: WebSecurityIssue[] = []
  const seen = new Set<string>()
  for (const f of walked.files) {
    const lines = readTextLines(f.abs)
    if (!lines) continue
    scanWebLines(lines, f.rel, issues, seen)
    if (f.rel.toLowerCase().endsWith(".html") || f.rel.toLowerCase().endsWith(".htm")) {
      const meta = findMetaCsp(lines.join("\n"))
      if (meta.found && meta.empty) {
        const key = `${f.rel}:0:missing_csp`
        if (!seen.has(key) && issues.length < 50) {
          seen.add(key)
          issues.push({ type: "missing_csp", file: f.rel, line: 0, severity: "medium" })
        }
      }
    }
  }
  return { issues }
}

/** Pemeriksaan preview yang sedang jalan: header CSP, meta CSP, script se-origin. */
export async function auditWebRemote(
  targetUrl: string,
  routeLabel: string,
  signal?: AbortSignal,
): Promise<{ issues: WebSecurityIssue[]; error?: string }> {
  const issues: WebSecurityIssue[] = []
  const seen = new Set<string>()
  let res: Response
  try {
    res = await fetchWithTimeout(targetUrl, 15000, { signal })
  } catch (err) {
    return { issues, error: `gagal memuat preview: ${(err as Error).message}` }
  }
  if (res.status >= 400) {
    return { issues, error: `preview membalas HTTP ${res.status} untuk ${targetUrl}` }
  }
  const html = await res.text().catch(() => "")
  const headerCsp = res.headers.get("content-security-policy")
  const meta = findMetaCsp(html)
  const cspMissing =
    (headerCsp !== null && !headerCsp.trim()) || (meta.found && meta.empty) || (headerCsp === null && !meta.found)
  if (cspMissing) {
    issues.push({ type: "missing_csp", file: routeLabel, line: 0, severity: "medium" })
  }

  // pola http:// di markup halaman itu sendiri
  scanWebLines(html.split("\n"), routeLabel, issues, seen)

  // script se-origin yang dimuat halaman
  const origin = new URL(targetUrl).origin
  const srcs = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]).slice(0, 20)
  for (const src of srcs) {
    let scriptUrl: URL
    try {
      scriptUrl = new URL(src, targetUrl)
    } catch {
      continue
    }
    if (scriptUrl.origin !== origin) continue
    try {
      const sr = await fetchWithTimeout(scriptUrl.href, 15000, { signal })
      if (sr.status >= 400) continue
      const code = await sr.text()
      scanWebLines(code.split("\n"), scriptUrl.pathname, issues, seen)
    } catch {
      // script gagal dimuat bukan temuan audit ini
    }
    if (issues.length >= 50) break
  }
  return { issues }
}
