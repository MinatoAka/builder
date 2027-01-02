import { Plugin } from "@opencode/plugin"
import { extractLatestUserText } from "./context-text.ts"

export { extractLatestUserText }
import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { ErrorStore, cleanAnsi, parseErrors, type BuilderError } from "./errors.ts"
import { resolveInsideProject, resolveProjectDir } from "./paths.ts"
import { isCheckableFile, checkSyntax } from "./syntax.ts"
import { detectPackageManager, ensurePreview, findScriptCommand, probe, stopPreview, type PreviewState } from "./preview.ts"
import {
  aggregateBenchmarks,
  detectApkCommand,
  detectWebOutDir,
  directorySizeBytes,
  findApk,
  parseBenchmarkOutput,
  pickExistingOutDir,
  runCommand,
  summarizeTimes,
  timeCommandRuns,
  type ApkType,
} from "./build.ts"
import { runDomAudit, type AuditKind } from "./audit.ts"
import { inspectApk, inspectApkSecurity, scanApkSlop } from "./apk.ts"
import { auditWebRemote, scanSecrets, scanSlop, scanWebSecurityStatic } from "./security.ts"
import { auditRuntimeSecurity } from "./runtime-security.ts"
import { auditDependencies } from "./deps.ts"
import { checkPainter } from "./painter.ts"
import { cleanProject } from "./clean.ts"
import { fetchWithTimeout } from "./http.ts"
import { clampScreenshotSize, findBrowser, findExecutable, takeScreenshot } from "./screenshot.ts"
import { runInBrowser, runInLightpanda } from "./cdp.ts"
import { fetchViaVpanda, findVpandaHelper } from "./vpanda.ts"
import { findLightpanda } from "./lightpanda.ts"
import { createFetchState, htmlToMarkdown, optimizedFetch } from "./webfetch.ts"
import { clampWsDurationMs, clampWsMaxFrames, probeWebSocket } from "./ws-probe.ts"
import { listProjectFiles } from "./files.ts"
import { detectTestCommand, runTestCommand, type TestKind } from "./test-run.ts"
import {
  ansiColorStats,
  auditTuiText,
  auditTuiTheme,
  displayWidth,
  captureTuiSession,
  type AnsiColorStats,
  type TuiAuditIssue,
  detectTuiPreset,
  GRADIENT_PRESETS,
  gradientGoSnippet,
  gradientText,
  hasTuiSession,
  killTuiSession,
  pasteTuiText,
  renderTuiHtml,
  resizeTuiSession,
  scanTuiSourceSlop,
  sendTuiKeys,
  sendTuiMouse,
  startTuiSession,
  tuiSlopMetrics,
  TUI_KEY_DEFAULT_DELAY_MS,
  tuiStateLine,
  stripAnsi,
  waitForScreen,
} from "./tui.ts"

// Builder tools: tool khusus UI/painter supaya AI tidak menebak-nebak.
// Semua tool mengembalikan { ok, ... } JSON kecil — bukan log mentah.

export interface BuilderOptions {
  enabled: boolean
  autoStart: boolean
  previewPort?: number
  previewTimeoutMs: number
  browserPath?: string
  /** Path biner Lightpanda untuk fallback render builder_webfetch (default: env BUILDER_LIGHTPANDA → PATH → ~/.local/bin). */
  lightpandaPath?: string
  /** Path vpanda-helper (V) untuk jalur render builder_webfetch; bila ditemukan, challenge Cloudflare dirender lewat v-panda dulu (backend lightpanda, lalu CDP TS lama, terakhir backend chromium bila binernya ada), gagal/absen jatuh ke jalur berikutnya (default: env BUILDER_VPANDA_HELPER → PATH → ~/.local/bin). */
  vpandaHelperPath?: string
  screenshotWidth: number
  screenshotHeight: number
  screenshotTimeoutMs: number
  buildTimeoutMs: number
  /** Sembunyikan grup build/audit/clean sampai niatnya terdeteksi (default true). */
  autoHide: boolean
  /** Tampilkan semua tool builder selalu (mengalahkan autoHide). */
  forceOn: boolean
}

export type BuilderGroup = "build" | "audit" | "clean" | "tui" | "bench" | "test"

/**
 * Tool inti yang selalu tampil; sisanya per grup niat. Delapan tool
 * tui_* dulu termasuk inti dengan alasan "ringan" — pengukuran
 * skema (nama+deskripsi+input) membantahnya: gabungan tui_* adalah
 * yang terberat (~11,3rb char, >50% beban core). Kini grup "tui"
 * sendiri, menyala lewat niat terminal/TUI atau /builder-on.
 * Trio bench/backtest (~3,4rb char) berikutnya dengan pola sama.
 */
export const BUILDER_CORE_TOOLS = new Set([
  "builder_write_file",
  "builder_preview",
  "builder_screenshot",
  "builder_get_errors",
  "builder_list_files",
  "builder_check_painter",
  "builder_set_route",
  "builder_set_theme",
  "builder_worktree",
  "builder_webfetch",
  "builder_agents_scaffold",
  "builder_git",
  "builder_chain",
])

export const BUILDER_GROUP_TOOLS: Record<BuilderGroup, string[]> = {
  build: ["builder_build_web", "builder_build_apk", "builder_web_studio", "builder_apk_studio"],
  audit: [
    "builder_audit_layout",
    "builder_audit_contrast",
    "builder_audit_accessibility",
    "builder_audit_performance",
    "builder_audit_secrets",
    "builder_audit_slop",
    "builder_audit_slop_rendered",
    "builder_audit_deps",
    "builder_audit_web_security",
    "builder_ws_probe",
    "builder_audit_apk",
    "builder_audit_apk_security",
  ],
  clean: ["builder_clean"],
  tui: [
    "builder_tui_capture",
    "builder_tui_keys",
    "builder_tui_audit",
    "builder_tui_render",
    "builder_tui_gradient",
    "builder_tui_screenshot",
    "builder_tui_theme_audit",
    "builder_tui_matrix",
    "builder_tui_studio",
  ],
  bench: ["builder_bench", "builder_bench_compare", "builder_bench_cmd", "builder_backtest_sweep"],
  test: ["builder_test_cmd"],
}

// Intent disengaja sempit: hanya operasi berat eksplisit per grup yang
// menyalakan grupnya (satu grup aktif tidak menyeret grup lain), dan
// frasa negasi ("jangan build dulu, audit saja") dibuang dulu supaya
// kata di belakangnya tidak ikut terpicu. Mode semua-grup untuk
// proyek besar tersedia manual lewat /builder-on.
const BUILD_INTENT =
  /\b(build\s+(web|apk(?:nya)?|production|bundle|app|aplikasi|proyek|versi\s+rilis)|bangun\s+(web|apk(?:nya)?|aplikasi|proyek)|compile\s+(web|apk(?:nya)?|proyek)|(membuat|buat|buatkan|bikin|hasilkan|package|kemas|make|create|generate|produce)\s+((a|an|the)\s+)?(web|apk|aplikasi|app|bundle|proyek|project|android|application)|siapkan\s+rilis|rilis\s+(web|apk)|production\s+build|(studio\s+(web|apk)|web\s+studio|apk\s+studio)|(npm|pnpm|yarn|bun)\s+(run\s+)?build|vite\s+build|ekspor\s+webp?)\b/i
const AUDIT_INTENT =
  /\b(audit|security|keamanan|performa|performance|kontras|contrast|aksesibilitas|accessibility|secret|bocor|cve|vuln\w*|kerentanan|scan\s+(kode|code|codebase|repo|repository|proyek|project)|overflow)\b|\b(websocket|web\s*socket|ws\s*probe|probe\s*ws|endpoint\s*ws)\b|\b(ws|wss):\/\/|\b(cek|probe|tes|test|connect|hubungkan)\s+(ws|wss)\b/i
const CLEAN_INTENT =
  /\b(clean\s+(build|cache|dist|folder|proyek|project)|bersihkan\s+(cache|dist|build|folder|proyek|output)|kosongkan\s+(cache|dist|build|folder|output)|clear\s+cache|cleanup|hapus\s+(folder\s+)?(dist|cache|build|output))\b|\b(clean\s+up|clear\s+out)\b[^.?\n]{0,30}\b(dist|cache|build|folder|output)\b/i
const TUI_INTENT =
  /\b(tui|tmux|ansi|tampilan\s+terminal|terminal\s+(display|screen|view))\b|\bterminal\b[^.]{0,40}\b(capture|tangkap|screenshot|layar|render|audit|matrix|tema|theme|gradien|gradient)\b|\b(capture|tangkap|screenshot|render|audit|matrix)\b[^.]{0,24}\b(terminal|tui)\b|\b(cek|check|periksa|inspect|lihat|show|display|tampilkan)\s+[^.?\n]{0,30}\bterminal\b/i
const BENCH_INTENT =
  /\b(bench\w*|benchmark|backtest|sweep|bandingkan\s+(performa|kecepatan)|ukur\s+(performa|kecepatan|kinerja)|profiling|pprof)\b|\b(cek|check|ukur|measure|lihat|look\sat|bandingkan|compare)\s+[^.?\n]{0,30}\b(kecepatan|performa|performance|kinerja|speed)\b/i
const TEST_INTENT =
  /\b((jalankan|run|execute|exec|terapkan|cek|periksa|verifikasi|mulai)\s+(the\s+)?(tests?(?:nya)?|tes(?:nya)?|typecheck|tsc|go\s+vet|pytest|suite|pengujian)|typecheck|tipe\s*check|go\s+vet|pytest\b|npm\s+test|go\s+test)\b|\b(cek|check|periksa|jalankan|run|verifikasi)\b[^.?\n]{0,30}\b(tests?(?:nya)?|tes(?:nya)?|pengujian|suite)\b|\b(semua|semuanya|seluruh)\s+(tests?|tes|suite)\b|\b(tests?(?:nya)?|tes(?:nya)?)\s+(semua|semuanya)\b|\b(jalankan\s+)?(tes(?:nya)?|tests?(?:nya)?)\s+(sekarang|now)\b/i

export function detectBuilderGroups(text: string): BuilderGroup[] {
  const unnegated = text
    .replace(/\bjangan\s+(build|bangun|compile|audit|clean|bersihkan|tui|bench|backtest|test|typecheck|websocket|ws)\b[^,.;]*/gi, "")
    .replace(/\bnot\s+(build|compile|audit|clean|tui|bench|backtest|test|typecheck|websocket|ws)\b[^,.;]*/gi, "")
  const groups: BuilderGroup[] = []
  if (BUILD_INTENT.test(unnegated)) groups.push("build")
  if (AUDIT_INTENT.test(unnegated)) groups.push("audit")
  if (CLEAN_INTENT.test(unnegated)) groups.push("clean")
  if (TUI_INTENT.test(unnegated)) groups.push("tui")
  if (BENCH_INTENT.test(unnegated)) groups.push("bench")
  if (TEST_INTENT.test(unnegated)) groups.push("test")
  return groups
}

// collectText + extractLatestUserText ada di ./context-text.ts — salinan
// kanonis identik antar-plugin (memory/reviewer/deployer/builder/writer),
// di-hash oleh test agar tidak drift. Lihat docs/arsitektur.md.

export function resolveOptions(raw: Record<string, unknown> | undefined): BuilderOptions {
  const o = raw ?? {}
  const num = (v: unknown, dflt: number) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : dflt
  const port =
    typeof o.previewPort === "number" && Number.isInteger(o.previewPort) && o.previewPort >= 1 && o.previewPort <= 65535
      ? o.previewPort
      : undefined
  return {
    enabled: o.enabled !== false,
    autoStart: o.autoStart !== false,
    previewPort: port,
    previewTimeoutMs: num(o.previewTimeoutMs, 15000),
    browserPath: typeof o.browserPath === "string" && o.browserPath.trim() ? o.browserPath.trim() : undefined,
    lightpandaPath: typeof o.lightpandaPath === "string" && o.lightpandaPath.trim() ? o.lightpandaPath.trim() : undefined,
    vpandaHelperPath: typeof o.vpandaHelperPath === "string" && o.vpandaHelperPath.trim() ? o.vpandaHelperPath.trim() : undefined,
    screenshotWidth: clampScreenshotSize(num(o.screenshotWidth, 1280), num(o.screenshotHeight, 800)).width,
    screenshotHeight: clampScreenshotSize(num(o.screenshotWidth, 1280), num(o.screenshotHeight, 800)).height,
    screenshotTimeoutMs: num(o.screenshotTimeoutMs, 30000),
    buildTimeoutMs: num(o.buildTimeoutMs, 600000),
    autoHide: o.autoHide !== false,
    forceOn: o.forceOn === true,
  }
}

export type BuilderTheme = "light" | "dark"

interface State {
  root: string
  options: BuilderOptions
  store: ErrorStore
  preview: PreviewState
  /** Route yang di-set builder_set_route; dipakai screenshot bila input kosong. */
  route?: string
  /** Tema yang di-set builder_set_theme; diteruskan ke Chrome saat screenshot. */
  theme?: BuilderTheme
  /** Rantai antrean screenshot: panggilan paralel dijalankan berurutan pada file yang sama. */
  screenshotChain?: Promise<unknown>
  /** Sesi tmux TUI yang dibuat plugin ini: nama -> dimensi (+ sandbox bila ada). */
  tuiSessions: Map<
    string,
    {
      cols: number
      rows: number
      sandbox?: { dir: string; hashes: Map<string, string> }
      lastAudit?: { hash: string; cols: number; issues: TuiAuditIssue[]; total_issues: number; lines: number; colors: AnsiColorStats }
    }
  >
  /** Screenshot TUI terakhir per sesi (untuk mode bandingkan tui_screenshot). */
  tuiShots: Map<string, { file: string; plain: string; width?: number; height?: number; cols?: number }>
  /** Grup tool yang sudah diaktifkan niatnya per sesi (auto-hide builder). */
  activeGroups: Map<string, Set<BuilderGroup>>
  storage?: {
    get?: (key: string) => Promise<unknown>
    set?: (key: string, value: unknown) => Promise<unknown>
  }
}

/** Normalisasi route untuk builder_set_route: selalu mulai "/", tanpa host/spasi/segmen ".." */
export function normalizeRoute(input: unknown): { ok: boolean; route: string; error?: string } {
  if (typeof input !== "string") {
    return { ok: false, route: "", error: "route harus string" }
  }
  // string kosong = cabut route tersimpan (kembali ke default "/")
  if (!input.trim()) return { ok: true, route: "" }
  const raw = input.trim()
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || raw.startsWith("//") || raw.includes("\\")) {
    return { ok: false, route: raw, error: "route harus path relatif di dalam aplikasi, contoh /camp/1" }
  }
  if (/\s/.test(raw)) return { ok: false, route: raw, error: "route tidak boleh mengandung spasi" }
  const suffixAt = raw.search(/[?#]/)
  const pathPart = suffixAt >= 0 ? raw.slice(0, suffixAt) : raw
  const suffix = suffixAt >= 0 ? raw.slice(suffixAt) : ""
  if (pathPart.split("/").some((seg) => seg === "..")) {
    return { ok: false, route: raw, error: "route tidak boleh mengandung segmen .." }
  }
  let route = "/" + pathPart.replace(/^\/+/, "")
  if (route.length > 1) route = route.replace(/\/+$/, "")
  return { ok: true, route: route + suffix }
}

/** Normalisasi tema: light/dark, atau "auto"/"" untuk mencabut tema tersimpan. */
export function normalizeTheme(
  input: unknown,
): { ok: boolean; theme: BuilderTheme | "auto" | ""; error?: string } {
  const value = typeof input === "string" ? input.trim().toLowerCase() : ""
  if (value === "light" || value === "dark") return { ok: true, theme: value }
  if (value === "" || value === "auto") return { ok: true, theme: "auto" }
  return { ok: false, theme: value as BuilderTheme | "", error: 'theme harus "light", "dark", atau "auto"' }
}

function jsonResult(output: Record<string, unknown>, metadata?: Record<string, unknown>) {
  // Sanitasi lewat round-trip JSON: validator skema Code Mode menolak
  // nilai undefined eksplisit pada objek output ("Expected JSON value")
  // walau JSON.stringify untuk content membuangnya diam-diam. Round-trip
  // menyamakan objek output dengan content-nya — semua tool builder
  // terlindung dari kelas bug ini, bukan hanya studio yang ketahuan.
  let clean: Record<string, unknown> = output
  try {
    clean = JSON.parse(JSON.stringify(output)) as Record<string, unknown>
  } catch {
    clean = output
  }
  const cleanMeta = metadata ? { builder: metadata } : undefined
  return { output: clean, content: JSON.stringify(clean), metadata: cleanMeta }
}

function resultText(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined
  const r = result as { output?: unknown; content?: unknown }
  if (typeof r.output === "string") return r.output
  if (typeof r.content === "string") return r.content
  if (Array.isArray(r.content)) {
    const texts = r.content.filter(
      (p): p is { type: "text"; text: string } =>
        !!p && typeof p === "object" && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string",
    )
    if (texts.length > 0) return texts.map((p) => p.text).join("\n")
  }
  return undefined
}

async function fetchText(
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ status: number; text: string } | undefined> {
  try {
    const res = await fetchWithTimeout(url, timeoutMs, { signal })
    return { status: res.status, text: await res.text() }
  } catch {
    return undefined
  }
}

/** Selalu pastikan preview: untuk screenshot/get_errors yang butuh server hidup. */
async function ensureUp(state: State, port: number | undefined, signal?: AbortSignal) {
  return ensurePreview({
    root: state.root,
    port: port ?? state.preview.port ?? state.options.previewPort,
    timeoutMs: state.options.previewTimeoutMs,
    autoStart: state.options.autoStart,
    state: state.preview,
    signal,
  })
}

export function resolveTargetUrl(
  state: State,
  input: { url?: unknown; route?: unknown },
  base: string,
): string | undefined {
  const rawUrl = typeof input.url === "string" ? input.url.trim() : undefined
  const rawRoute = typeof input.route === "string" ? input.route.trim() : undefined
  if (rawUrl) {
    try {
      const u = new URL(rawUrl)
      if (u.protocol === "http:" || u.protocol === "https:") return u.href
      return undefined
    } catch {
      // bukan URL absolut — anggap route relatif terhadap base
      return joinRoute(base, rawUrl)
    }
  }
  if (rawRoute) return joinRoute(base, rawRoute)
  if (state.route) return joinRoute(base, state.route)
  return base
}

function joinRoute(base: string, route: string): string {
  try {
    const origin = new URL(base)
    const clean = "/" + route.replace(/^\/+/, "")
    return origin.origin + clean
  } catch {
    return base
  }
}

const secretIssueSchema = {
  type: "object",
  properties: {
    file: { type: "string" },
    line: { type: "number" },
    type: { type: "string" },
  },
  required: ["file", "line", "type"],
  additionalProperties: false,
}

const depIssueSchema = {
  type: "object",
  properties: {
    package: { type: "string" },
    version: { type: "string" },
    severity: { type: "string" },
  },
  required: ["package", "version", "severity"],
  additionalProperties: false,
}

const webSecurityIssueSchema = {
  type: "object",
  properties: {
    type: { type: "string" },
    file: { type: "string" },
    line: { type: "number" },
    severity: { type: "string" },
  },
  required: ["type", "file", "line"],
  additionalProperties: false,
}

const apkSecurityIssueSchema = {
  type: "object",
  properties: {
    type: { type: "string" },
    severity: { type: "string" },
    message: { type: "string" },
    permission: { type: "string" },
    component: { type: "string" },
    source: { type: "string" },
  },
  required: ["type", "severity", "message"],
  additionalProperties: false,
}

const auditIssueSchema = {
  type: "object",
  properties: {
    type: { type: "string" },
    selector: { type: "string" },
    message: { type: "string" },
  },
  required: ["type", "message"],
  additionalProperties: true,
}

const errorItemSchema = {
  type: "object",
  properties: {
    file: { type: "string" },
    line: { type: "number" },
    message: { type: "string" },
  },
  required: ["file", "line", "message"],
  additionalProperties: false,
}

function buildTools(state: State) {
  const { root, options, store } = state

  const writeFile = async (input: any, ctx: any) => {
    const inputPath = typeof input?.path === "string" ? input.path : ""
    const content = typeof input?.content === "string" ? input.content : undefined
    if (content === undefined) return jsonResult({ ok: false, path: inputPath, error: "content harus string" })

    const resolved = resolveInsideProject(root, inputPath)
    if (!resolved.ok) return jsonResult({ ok: false, path: inputPath, error: resolved.error })

    // Validasi syntax dulu: file rusak tidak ditulis, versi terakhir yang baik tetap utuh.
    let syntaxVia = "skipped-non-js"
    if (isCheckableFile(resolved.rel)) {
      const syntax = checkSyntax(content, resolved.rel, root)
      syntaxVia = syntax.via
      if (syntax.checked && syntax.errors.length > 0) {
        store.add(syntax.errors, [resolved.rel])
        return jsonResult(
          { ok: false, path: resolved.rel, errors: syntax.errors },
          { syntaxVia, checked: true },
        )
      }
    }

    let tmp = ""
    try {
      fs.mkdirSync(path.dirname(resolved.abs), { recursive: true })
      tmp = `${resolved.abs}.builder-tmp-${process.pid}-${Date.now()}`
      fs.writeFileSync(tmp, content, "utf8")
      fs.renameSync(tmp, resolved.abs)
    } catch (err) {
      if (tmp) {
        try {
          fs.unlinkSync(tmp)
        } catch {}
      }
      return jsonResult({ ok: false, path: resolved.rel, error: `gagal tulis file: ${(err as Error).message}` })
    }

    // Menulis ke filesystem memicu watcher/HMR dev server dengan sendirinya.
    store.clearFile(resolved.rel)
    store.markWritten(resolved.rel)
    void ctx
    return jsonResult({ ok: true, path: resolved.rel }, { syntaxVia, bytes: Buffer.byteLength(content) })
  }

  const preview = async (input: any, ctx: any) => {
    if (
      input?.port !== undefined &&
      (typeof input.port !== "number" || !Number.isInteger(input.port) || input.port < 1 || input.port > 65535)
    ) {
      return jsonResult({
        ok: false,
        url: `http://127.0.0.1:${state.preview.port ?? state.options.previewPort ?? 5173}/`,
        running: false,
        error: "port harus bilangan bulat 1-65535",
      })
    }
    const port = typeof input?.port === "number" ? input.port : undefined
    const r = await ensureUp(state, port, ctx?.signal)
    const output: Record<string, unknown> = { ok: r.ok, url: r.url, running: r.running }
    if (r.started !== undefined) output.started = r.started
    if (r.error) output.error = r.error
    return jsonResult(output, { script: state.preview.script })
  }

  const screenshotOnce = async (input: any, ctx: any) => {
    const rawUrl = typeof input?.url === "string" ? input.url.trim() : ""
    const rawRoute = typeof input?.route === "string" ? input.route.trim() : ""
    let absolute = false
    if (rawUrl) {
      try {
        const u = new URL(rawUrl)
        absolute = u.protocol === "http:" || u.protocol === "https:"
      } catch {}
    }
    let base = state.preview.url
    if (!absolute) {
      const up = await ensureUp(state, undefined, ctx?.signal)
      if (!up.running) {
        return jsonResult({
          ok: false,
          file: "",
          error: up.error ?? "preview tidak jalan — panggil builder_preview dulu",
        })
      }
      base = up.url
    }
    const target = resolveTargetUrl(
      state,
      { url: rawUrl || undefined, route: rawRoute || undefined },
      base ?? "http://127.0.0.1:5173/",
    )
    if (!target) return jsonResult({ ok: false, file: "", error: "url harus http/https atau route relatif" })

    const { width, height } = clampScreenshotSize(
      clampInt(input?.width, options.screenshotWidth, 240, 3000) ?? options.screenshotWidth,
      clampInt(input?.height, options.screenshotHeight, 200, 2400) ?? options.screenshotHeight,
    )
    const outFile = path.join(os.tmpdir(), "builder-preview.png")
    const r = await takeScreenshot({
      url: target,
      outFile,
      width,
      height,
      timeoutMs: options.screenshotTimeoutMs,
      browserPath: options.browserPath,
      helperPath: options.vpandaHelperPath,
      colorScheme: state.theme,
      signal: ctx?.signal,
    })
    if (!r.ok) return jsonResult({ ok: false, file: outFile, error: r.error })
    return {
      output: { ok: true, file: r.file },
      content: [
        { type: "text" as const, text: JSON.stringify({ ok: true, file: r.file }) },
        { type: "file" as const, uri: pathToFileURL(r.file).href, mime: "image/png", name: "preview.png" },
      ],
      metadata: { builder: { url: target, width, height, ...(state.theme ? { theme: state.theme } : {}) } },
    }
  }

  // Screenshot memakai satu file output bersama — panggilan paralel
  // dijalankan berurutan supaya tidak saling menimpa di tengah jalan.
  const screenshot = async (input: any, ctx: any) => {
    const run = () => screenshotOnce(input, ctx)
    const result = state.screenshotChain ? state.screenshotChain.then(run, run) : run()
    state.screenshotChain = result.catch(() => {})
    return result
  }

  const getErrors = async (input: any, ctx: any) => {
    void input
    // 1) output server preview yang ter-buffer plugin — hanya yang belum
    //    pernah diparse (kurson), supaya error yang sudah diperbaiki
    //    tidak bangkit lagi dari buffer lama.
    const buf = state.preview.output
    const cursor = state.preview.outputConsumed ?? 0
    const fresh = cursor <= buf.length ? buf.slice(cursor) : buf
    if (fresh) store.add(parseErrors(fresh, root))
    state.preview.outputConsumed = buf.length
    // 2) pastikan preview terdeteksi untuk probe vite di bawah
    await ensureUp(state, undefined, ctx?.signal)
    const base = state.preview.url
    if (base && (await probe(base, 900, ctx?.signal))) {
      for (const rel of store.recent().slice(-10)) {
        const got = await fetchText(`${base.replace(/\/$/, "")}/${rel}`, 1500, ctx?.signal)
        if (!got || got.status < 400) continue
        const parsed = parseErrors(got.text, root)
        store.add(
          parsed.length
            ? parsed
            : [{ file: rel, line: 0, message: cleanAnsi(got.text).replace(/\s+/g, " ").trim().slice(0, 300) || `HTTP ${got.status}` }],
          [rel],
        )
      }
    }
    return jsonResult({ ok: true, errors: store.list(20) })
  }

  const setRoute = async (input: any) => {
    const n = normalizeRoute(input?.route)
    if (!n.ok) return jsonResult({ ok: false, route: n.route, error: n.error })
    state.route = n.route || undefined
    return jsonResult({ ok: true, route: n.route })
  }

  const setTheme = async (input: any) => {
    const n = normalizeTheme(input?.theme)
    if (!n.ok) return jsonResult({ ok: false, theme: n.theme, error: n.error })
    state.theme = n.theme === "auto" ? undefined : (n.theme as BuilderTheme)
    return jsonResult({ ok: true, theme: n.theme })
  }

  const listFiles = async (input: any) => {
    const dir = typeof input?.dir === "string" ? input.dir : undefined
    const ext = typeof input?.ext === "string" && input.ext.trim() ? input.ext.trim() : undefined
    const pattern = typeof input?.pattern === "string" && input.pattern.trim() ? input.pattern : undefined
    const typeRaw = typeof input?.type === "string" && input.type.trim() ? input.type.trim() : undefined
    if (typeRaw && typeRaw !== "file" && typeRaw !== "dir" && typeRaw !== "exec") {
      return jsonResult({ ok: false, files: [], error: `type tidak valid: ${typeRaw} (file|dir|exec)` })
    }
    const r = listProjectFiles(root, dir, { ext, pattern, type: typeRaw as "file" | "dir" | "exec" | undefined })
    if (!r.ok) return jsonResult({ ok: false, files: [], error: r.error })
    const output: Record<string, unknown> = { ok: true, files: r.files }
    if (r.truncated) output.truncated = true
    return jsonResult(output)
  }

  const buildWeb = async (input: any, ctx: any) => {
    void input
    const cmd = findScriptCommand(root, ["build"])
    if (!cmd) {
      return jsonResult({
        ok: false,
        dir: "",
        error: "tidak ada script build di package.json untuk dijalankan",
      })
    }
    const run = await runCommand({
      root,
      program: cmd.program,
      args: cmd.args,
      timeoutMs: options.buildTimeoutMs,
      signal: ctx?.signal,
    })
    if (run.spawnError) {
      return jsonResult({ ok: false, dir: "", error: `gagal menjalankan ${cmd.program}: ${run.spawnError}` })
    }
    if (run.aborted) {
      return jsonResult({ ok: false, dir: "", errors: [], error: "build dibatalkan" })
    }
    if (run.code !== 0) {
      const errors = parseErrors(run.output, root, 20)
      if (errors.length) store.add(errors)
      return jsonResult({
        ok: false,
        dir: "",
        errors,
        error: run.timedOut
          ? `build timeout setelah ${options.buildTimeoutMs}ms`
          : `build gagal (exit ${run.code})`,
      })
    }
    const dir = pickExistingOutDir(root, detectWebOutDir(root))
    if (!dir) {
      return jsonResult({
        ok: false,
        dir: "",
        errors: [],
        error: "build selesai tanpa error, tapi tidak ada direktori output yang ditemukan (dist/build/out/.output)",
      })
    }
    return jsonResult({ ok: true, dir: `${dir}/`, state_line: tuiStateLine({ ok: true, screen: `build web selesai: ${dir}/` }) }, { script: cmd.script })
  }

  const buildApk = async (input: any, ctx: any) => {
    const rawType = input?.type === undefined ? "debug" : typeof input.type === "string" ? input.type.trim().toLowerCase() : ""
    if (rawType !== "debug" && rawType !== "release") {
      return jsonResult({ ok: false, apk: "", error: 'type harus "debug" atau "release"' })
    }
    const type = rawType as ApkType
    const cmd = detectApkCommand(root, type)
    if (!cmd) {
      return jsonResult({
        ok: false,
        apk: "",
        error: "tidak ditemukan pubspec.yaml (Flutter) maupun gradlew (Android/Gradle) di proyek",
      })
    }
    const run = await runCommand({
      root: path.join(root, cmd.cwdRel),
      program: cmd.program,
      args: cmd.args,
      timeoutMs: options.buildTimeoutMs,
      signal: ctx?.signal,
    })
    if (run.spawnError) {
      return jsonResult({
        ok: false,
        apk: "",
        error: `gagal menjalankan ${cmd.program}: ${run.spawnError} (sudah terinstall dan ada di PATH?)`,
      })
    }
    if (run.aborted) {
      return jsonResult({ ok: false, apk: "", errors: [], error: "build APK dibatalkan" })
    }
    if (run.code !== 0) {
      const errors = parseErrors(run.output, root, 20)
      if (errors.length) store.add(errors)
      return jsonResult({
        ok: false,
        apk: "",
        errors,
        error: run.timedOut
          ? `build APK timeout setelah ${options.buildTimeoutMs}ms`
          : `build APK gagal (exit ${run.code})`,
      })
    }
    const apk = findApk(root, type, cmd)
    if (!apk) {
      return jsonResult({
        ok: false,
        apk: "",
        error: "build selesai tanpa error, tapi tidak ada file .apk yang ditemukan di folder build/",
      })
    }
    return jsonResult({ ok: true, apk, state_line: tuiStateLine({ ok: true, screen: `build APK selesai: ${apk}` }) }, { via: cmd.via, type })
  }

  const checkPainterTool = async (input: any) => {
    const inputPath = typeof input?.path === "string" ? input.path : ""
    if (!inputPath) return jsonResult({ ok: false, valid: false, error: "path harus string tidak kosong" })
    const resolved = resolveInsideProject(root, inputPath)
    if (!resolved.ok) return jsonResult({ ok: false, valid: false, error: resolved.error })

    let stat: fs.Stats
    try {
      stat = fs.statSync(resolved.abs)
    } catch {
      return jsonResult({ ok: false, valid: false, error: `file tidak ditemukan: ${resolved.rel}` })
    }
    if (!stat.isFile()) return jsonResult({ ok: false, valid: false, error: `bukan file: ${resolved.rel}` })

    let content: string
    try {
      content = fs.readFileSync(resolved.abs, "utf8")
    } catch (err) {
      return jsonResult({ ok: false, valid: false, error: `gagal membaca file: ${(err as Error).message}` })
    }

    const result = checkPainter(content, resolved.rel, root)
    if (!result.supported) {
      return jsonResult({
        ok: false,
        valid: false,
        error: `format tidak didukung untuk dicek (perlu JS/TS/SVG/XML): ${resolved.rel}`,
      })
    }
    if (!result.checked) {
      return jsonResult({
        ok: false,
        valid: false,
        checked: false,
        errors: [],
        error: "syntax file ini tidak bisa diperiksa di lingkungan ini (parser tidak tersedia) — valid tidak diklaim",
      }, { via: result.via })
    }
    if (!result.valid) {
      store.add(result.errors, [resolved.rel])
      return jsonResult(
        { ok: true, valid: false, checked: true, errors: result.errors },
        { via: result.via },
      )
    }
    store.clearFile(resolved.rel)
    return jsonResult({ ok: true, valid: true, checked: true }, { via: result.via })
  }

  const cleanTool = async (input: any) => {
    void input
    // Cache preview tidak bisa dibersihkan dengan aman selagi dev server
    // hasil start plugin masih berjalan — matikan dulu (process-group).
    stopPreview(state.preview)

    const { removed, failures } = cleanProject(root)

    // File screenshot terakhir adalah cache preview juga.
    const shot = path.join(os.tmpdir(), "builder-preview.png")
    try {
      if (fs.existsSync(shot)) {
        fs.unlinkSync(shot)
        removed.push(shot)
      }
    } catch {
      failures.push(`${shot}: gagal menghapus file screenshot`)
    }

    if (failures.length) {
      return jsonResult({ ok: false, removed, error: failures.join("; ") })
    }
    return jsonResult({ ok: true, removed })
  }

  async function auditRouteTarget(routeInput: unknown, signal?: AbortSignal): Promise<{ url: string } | { error: string }> {
    const effective = typeof routeInput === "string" && routeInput.trim() ? routeInput : state.route
    if (!effective) return { error: "route tidak diberikan dan belum ada route tersimpan dari builder_set_route" }
    const n = normalizeRoute(effective)
    if (!n.ok) return { error: n.error ?? "route tidak valid" }
    const up = await ensureUp(state, undefined, signal)
    if (!up.running) return { error: up.error ?? "preview tidak jalan — panggil builder_preview dulu" }
    return { url: resolveTargetUrl(state, { route: n.route }, up.url) ?? up.url }
  }

  const domAudit = (kind: AuditKind) => async (input: any, ctx: any) => {
    const fail = (error: string) =>
      jsonResult(kind === "contrast" ? { ok: false, score: 0, issues: [], error } : { ok: false, issues: [], error })
    const target = await auditRouteTarget(input?.route, ctx?.signal)
    if ("error" in target) return fail(target.error)
    const r = await runDomAudit(kind, {
      url: target.url,
      width: options.screenshotWidth,
      height: options.screenshotHeight,
      colorScheme: state.theme,
      timeoutMs: options.screenshotTimeoutMs,
      browserPath: options.browserPath,
      signal: ctx?.signal,
    })
    if (!r.ok) return fail(r.error)
    if (kind === "contrast") {
      const output: Record<string, unknown> = { ok: true, score: r.score as number, issues: r.issues, total: r.total }
      if (r.truncated) output.truncated = true
      return jsonResult(output, { url: target.url })
    }
    const output: Record<string, unknown> = { ok: true, issues: r.issues }
    if (r.total !== undefined) output.total_issues = r.total
    if (r.truncated) output.truncated = true
    return jsonResult(output, { url: target.url })
  }

  const auditPerformance = async (input: any, ctx: any) => {
    void input
    const outDir = detectWebOutDir(root)
    const bundleKb = Math.round((directorySizeBytes(root, outDir) / 1024) * 10) / 10
    const up = await ensureUp(state, undefined, ctx?.signal)
    if (!up.running) {
      return jsonResult({
        ok: false,
        bundle_kb: bundleKb,
        load_ms: 0,
        error: up.error ?? "preview tidak jalan — panggil builder_preview dulu",
      })
    }
    const url = resolveTargetUrl(state, {}, up.url) ?? up.url
    const started = performance.now()
    const got = await fetchText(url, Math.min(options.screenshotTimeoutMs, 30000), ctx?.signal)
    const loadMs = Math.round(performance.now() - started)
    if (!got) {
      return jsonResult({ ok: false, bundle_kb: bundleKb, load_ms: loadMs, error: `gagal memuat ${url}` })
    }
    if (got.status >= 400) {
      return jsonResult({ ok: false, bundle_kb: bundleKb, load_ms: loadMs, error: `preview membalas HTTP ${got.status} untuk ${url}` })
    }
    return jsonResult({ ok: true, bundle_kb: bundleKb, load_ms: loadMs }, { url, dir: `${outDir}/` })
  }

  type ApkPathCheck =
    | { ok: true; resolved: { abs: string; rel: string }; size: number; mb: number }
    | { ok: false; apk_mb: number; error: string }

  function validateApkPath(inputPath: string): ApkPathCheck {
    if (!inputPath) return { ok: false, apk_mb: 0, error: "apk_path harus string tidak kosong" }
    const resolved = resolveInsideProject(root, inputPath)
    if (!resolved.ok) return { ok: false, apk_mb: 0, error: resolved.error }
    if (!resolved.rel.toLowerCase().endsWith(".apk")) {
      return { ok: false, apk_mb: 0, error: `bukan file .apk: ${resolved.rel}` }
    }
    let size: number
    try {
      const stat = fs.statSync(resolved.abs)
      if (!stat.isFile()) return { ok: false, apk_mb: 0, error: `bukan file: ${resolved.rel}` }
      size = stat.size
    } catch {
      return { ok: false, apk_mb: 0, error: `file tidak ditemukan: ${resolved.rel}` }
    }
    const mb = Math.round((size / (1024 * 1024)) * 100) / 100
    let fd: number | undefined
    try {
      fd = fs.openSync(resolved.abs, "r")
      const head = Buffer.alloc(4)
      fs.readSync(fd, head, 0, 4, 0)
      if (head.readUInt32LE(0) !== 0x04034b50) {
        return { ok: false, apk_mb: mb, error: "file bukan APK/ZIP yang valid (signature lokal ZIP tidak ditemukan)" }
      }
    } catch (err) {
      return { ok: false, apk_mb: mb, error: `gagal membaca APK: ${(err as Error).message}` }
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd)
        } catch {}
      }
    }
    return { ok: true, resolved, size, mb }
  }

  const auditApk = async (input: any, ctx: any) => {
    const inputPath = typeof input?.apk_path === "string" ? input.apk_path : ""
    const checked = validateApkPath(inputPath)
    if (!checked.ok) return jsonResult({ ok: false, apk_mb: checked.apk_mb, permissions: [], error: checked.error })
    const info = await inspectApk(checked.resolved.abs, { signal: ctx?.signal, sizeBytes: checked.size })
    if (!info.manifestRead) {
      return jsonResult({
        ok: false,
        apk_mb: info.apkMb,
        permissions: [],
        error: "AndroidManifest tidak terbaca (permission/SDK tidak diketahui)",
      })
    }
    const output: Record<string, unknown> = { ok: true, apk_mb: info.apkMb, permissions: info.permissions }
    if (info.sdk) output.sdk = info.sdk
    return jsonResult(output, { path: checked.resolved.rel })
  }

  const auditSecrets = async (input: any) => {
    const dir = typeof input?.dir === "string" ? input.dir : undefined
    const r = scanSecrets(root, dir)
    if (r.error) return jsonResult({ ok: false, issues: [], error: r.error })
    const output: Record<string, unknown> = { ok: true, issues: r.issues }
    if (r.truncated) output.truncated = true
    return jsonResult(output)
  }

  const auditSlop = async (input: any) => {
    const dir = typeof input?.dir === "string" ? input.dir : undefined
    const r = scanSlop(root, dir)
    if (r.error) return jsonResult({ ok: false, issues: [], error: r.error })
    const output: Record<string, unknown> = { ok: true, issues: r.issues }
    if (r.truncated) output.truncated = true
    return jsonResult(output)
  }

  const auditDeps = async (input: any, ctx: any) => {
    void input
    const r = await auditDependencies(root, ctx?.signal)
    const output: Record<string, unknown> = { ok: r.ok, issues: r.issues }
    if (r.error) output.error = r.error
    return jsonResult(output)
  }

  const auditWebSecurity = async (input: any, ctx: any) => {
    const dir = typeof input?.dir === "string" && input.dir.trim() ? input.dir : undefined
    const routeRaw = typeof input?.route === "string" && input.route.trim() ? input.route : undefined
    const seen = new Set<string>()
    const issues: { type: string; file: string; line: number; severity: string }[] = []
    const merge = (list: typeof issues) => {
      for (const i of list) {
        const key = `${i.file}:${i.line}:${i.type}`
        if (seen.has(key) || issues.length >= 50) continue
        seen.add(key)
        issues.push(i)
      }
    }
    let runtime: unknown

    if (dir !== undefined || (!routeRaw && !state.route)) {
      const scanned = scanWebSecurityStatic(root, dir)
      if (scanned.error) return jsonResult({ ok: false, issues: [], error: scanned.error })
      merge(scanned.issues)
    }

    if (routeRaw || (!dir && state.route)) {
      const target = await auditRouteTarget(routeRaw, ctx?.signal)
      if ("error" in target) return jsonResult({ ok: false, issues, error: target.error })
      const remote = await auditWebRemote(target.url, routeRaw ?? state.route ?? "/", ctx?.signal)
      merge(remote.issues as typeof issues)
      if (remote.error) return jsonResult({ ok: false, issues, error: remote.error })

      // Audit runtime di browser yang sedang jalan: header respons
      // aktual, flag cookie, resource yang benar-benar dimuat, dan
      // permukaan DOM (script inline/handler/iframe). Hanya dengan
      // route — tanpa browser, jalur statis/remote di atas tetap jalan.
      const rt = await auditRuntimeSecurity({
        url: target.url,
        width: options.screenshotWidth,
        height: options.screenshotHeight,
        colorScheme: state.theme,
        timeoutMs: options.screenshotTimeoutMs,
        browserPath: options.browserPath,
        signal: ctx?.signal,
      })
      if (rt.ok) {
        runtime = rt
        for (const ri of rt.issues) {
          issues.push({
            type: ri.type,
            file: ri.url ?? routeRaw ?? state.route ?? "/",
            line: 0,
            severity: ri.severity,
          } as (typeof issues)[number])
        }
      } else if (/tidak ditemukan|browser/i.test(rt.error ?? "")) {
        runtime = { skipped: true, reason: rt.error }
      } else {
        return jsonResult({ ok: false, issues, error: rt.error })
      }
    }
    return jsonResult({ ok: true, issues, ...(runtime !== undefined ? { runtime } : {}) })
  }

  const auditApkSecurity = async (input: any) => {
    const inputPath = typeof input?.apk_path === "string" ? input.apk_path : ""
    const checked = validateApkPath(inputPath)
    if (!checked.ok) return jsonResult({ ok: false, permissions: [], issues: [], error: checked.error })
    const sec = inspectApkSecurity(checked.resolved.abs)
    if (!sec.manifestRead) {
      return jsonResult({
        ok: false,
        permissions: [],
        issues: [],
        error: "AndroidManifest tidak terbaca (audit keamanan tidak bisa dijalankan)",
      })
    }
    const output: Record<string, unknown> = { ok: true, permissions: sec.dangerousPermissions, issues: sec.issues }
    if (sec.sdk) output.sdk = sec.sdk
    return jsonResult(output, { path: checked.resolved.rel })
  }

  const clampInt = (v: unknown, dflt: number, min: number, max: number): number | undefined => {
    if (v === undefined) return dflt
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) return undefined
    return v
  }
  const truncateScreen = (screen: string): { screen: string; truncated: boolean } =>
    screen.length > 20000 ? { screen: `${screen.slice(0, 20000)}\n…[potongan layar terpotong]`, truncated: true } : { screen, truncated: false }

  // Mode output layar untuk capture/keys/studio:
  // - full (default, perilaku lama): screen polos (+screen_ansi bila color)
  // - plain: screen polos saja, tanpa screen_ansi walau color:true
  // - lines: tanpa field screen sama sekali, hanya hitungan baris
  //   (jalan hemat konteks untuk loop capture berulang; audit dan
  //   screenshot internal tetap memakai layar penuh).
  type ScreenOutputMode = "full" | "plain" | "lines"
  const screenOutputMode = (v: unknown): ScreenOutputMode => (v === "plain" || v === "lines" ? v : "full")
  const shapeScreen = (
    finalScreen: string,
    color: boolean,
    mode: ScreenOutputMode,
  ): { lines: number; screen?: string; screen_ansi?: string; truncated?: boolean } => {
    const plain = stripAnsi(finalScreen)
    const lines = plain.split("\n").length
    if (mode === "lines") return { lines }
    const out = truncateScreen(plain)
    return {
      lines,
      screen: out.screen,
      ...(out.truncated ? { truncated: true } : {}),
      ...(color && mode === "full" ? { screen_ansi: finalScreen.slice(0, 40000) } : {}),
    }
  }

  // --- Sandbox sesi TUI -------------------------------------------------------
  // Sesi sandbox berjalan di direktori temporer berisi salinan file
  // pilihan (default config.json + manifest JS bila ada), supaya
  // aplikasi yang menyimpan preferensi saat keluar tidak menyentuh
  // file asli project. Hash tiap file salinan dicatat; saat sesi
  // berhenti, diff ringkas (modified/added/deleted) dilaporkan.
  const SANDBOX_SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "out", "release", ".next", "coverage"])
  const TUI_SANDBOX_DEFAULT_FILES = ["config.json", "package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock"]

  const hashFileSha256 = (abs: string): string => crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex")

  const listSandboxFiles = (baseAbs: string, rel = ""): string[] => {
    const out: string[] = []
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(rel ? path.join(baseAbs, rel) : baseAbs, { withFileTypes: true })
    } catch {
      return out
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue
      const childRel = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (SANDBOX_SKIP_DIRS.has(e.name)) continue
        out.push(...listSandboxFiles(baseAbs, childRel))
      } else if (e.isFile()) {
        out.push(childRel.split(path.sep).join("/"))
        if (out.length > 5000) break
      }
    }
    return out
  }

  const createTuiSandbox = (
    requested: unknown,
    configPatch?: Record<string, string | number | boolean>,
  ): { ok: true; dir: string; hashes: Map<string, string>; copied: string[] } | { ok: false; error: string } => {
    let files: string[]
    if (Array.isArray(requested)) {
      if (!requested.every((x) => typeof x === "string" && x.trim().length > 0 && x.length <= 300)) {
        return { ok: false, error: "sandboxFiles harus array string non-kosong (maks. 300 karakter per entri)" }
      }
      if (requested.length > 50) return { ok: false, error: "sandboxFiles maks. 50 entri" }
      files = requested.map((x) => (x as string).trim())
    } else {
      files = [...TUI_SANDBOX_DEFAULT_FILES]
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "builder-tui-sandbox-"))
    const hashes = new Map<string, string>()
    const copied: string[] = []
    const fail = (error: string) => {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {}
      return { ok: false as const, error }
    }
    for (const entry of files) {
      const resolved = resolveInsideProject(root, entry)
      if (!resolved.ok) return fail(`sandboxFiles di luar proyek atau tidak valid: ${entry}`)
      let stat: fs.Stats
      try {
        stat = fs.lstatSync(resolved.abs)
      } catch {
        continue // file default yang tidak ada dilewati diam-diam
      }
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        for (const relFile of listSandboxFiles(resolved.abs)) {
          const srcAbs = path.join(resolved.abs, relFile)
          try {
            if (fs.statSync(srcAbs).size > 10 * 1024 * 1024) continue
          } catch {
            continue
          }
          const rel = `${resolved.rel}/${relFile}`
          const destAbs = path.join(dir, rel)
          fs.mkdirSync(path.dirname(destAbs), { recursive: true })
          fs.copyFileSync(srcAbs, destAbs)
          hashes.set(rel, hashFileSha256(destAbs))
          copied.push(rel)
          if (copied.length > 5000) return fail("sandbox melebihi 5000 file — persempit sandboxFiles")
        }
      } else if (stat.isFile() && stat.size <= 10 * 1024 * 1024) {
        const destAbs = path.join(dir, resolved.rel)
        fs.mkdirSync(path.dirname(destAbs), { recursive: true })
        fs.copyFileSync(resolved.abs, destAbs)
        hashes.set(resolved.rel, hashFileSha256(destAbs))
        copied.push(resolved.rel)
      }
    }
    // Patch config.json salinan (mis. {"theme":"aurora"}) — snapshot
    // hash diambil sesudah patch supaya diff hanya melaporkan
    // perubahan oleh aplikasi itu sendiri.
    if (configPatch && hashes.has("config.json")) {
      try {
        const cfgAbs = path.join(dir, "config.json")
        const cfg = JSON.parse(fs.readFileSync(cfgAbs, "utf8")) as Record<string, unknown>
        for (const [dotted, value] of Object.entries(configPatch)) {
          const segments = dotted.split(".")
          let node: Record<string, unknown> = cfg
          for (let i = 0; i < segments.length - 1; i++) {
            const cur = node[segments[i]]
            if (!cur || typeof cur !== "object" || Array.isArray(cur)) node[segments[i]] = {}
            node = node[segments[i]] as Record<string, unknown>
          }
          node[segments[segments.length - 1]] = value
        }
        fs.writeFileSync(cfgAbs, JSON.stringify(cfg, null, 2) + "\n", "utf8")
        hashes.set("config.json", hashFileSha256(cfgAbs))
      } catch {}
    }
    return { ok: true, dir, hashes, copied }
  }

  /** Biner executable di dist/build/out project (nama cocok modul/root diutamakan). */
  const findPackageBinary = (): string | undefined => {
    let preferred = path.basename(path.resolve(root))
    try {
      const m = fs.readFileSync(path.join(root, "go.mod"), "utf8").match(/^module\s+(\S+)/m)
      if (m) preferred = m[1].split("/").pop() ?? preferred
    } catch {}
    const candidates: string[] = []
    for (const dirName of ["dist", "build", "out"]) {
      const dirAbs = path.join(root, dirName)
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dirAbs, { withFileTypes: true })
      } catch {
        continue
      }
      for (const e of entries) {
        if (!e.isFile() || e.isSymbolicLink()) continue
        if (/\.(zip|json|txt|md|db|db-wal|db-shm)$/i.test(e.name)) continue
        const abs = path.join(dirAbs, e.name)
        try {
          if ((fs.statSync(abs).mode & 0o111) !== 0) candidates.push(abs)
        } catch {}
      }
    }
    return candidates.find((c) => path.basename(c) === preferred) ?? (candidates.length === 1 ? candidates[0] : undefined)
  }

  /** Build sekali biner Go ke dalam sandbox (dipakai sesudahnya oleh sesi). */
  const buildGoBinaryInto = async (
    sandboxDir: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; bin: string } | { ok: false; error: string }> => {
    let preferred = path.basename(path.resolve(root))
    try {
      const m = fs.readFileSync(path.join(root, "go.mod"), "utf8").match(/^module\s+(\S+)/m)
      if (m) preferred = m[1].split("/").pop() ?? preferred
    } catch {}
    let pkgArg = "."
    try {
      const cmdRoot = path.join(root, "cmd")
      const mains = fs
        .readdirSync(cmdRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && fs.existsSync(path.join(cmdRoot, e.name, "main.go")))
        .map((e) => e.name)
      if (mains.length === 1) {
        pkgArg = `./cmd/${mains[0]}`
        preferred = mains[0]
      }
    } catch {}
    const binDir = path.join(sandboxDir, ".builder-bin")
    const bin = path.join(binDir, preferred)
    try {
      fs.mkdirSync(binDir, { recursive: true })
    } catch {}
    try {
      fs.rmSync(bin, { force: true })
    } catch {}
    const r = await runCommand({ root, program: "go", args: ["build", "-o", bin, pkgArg], timeoutMs: 300000, signal, maxOutputChars: 200000 })
    if (r.spawnError || r.code !== 0) {
      const tail = r.output?.trim().split("\n").filter(Boolean).slice(-3).join(" | ").slice(0, 300) ?? ""
      return { ok: false, error: `build sandbox go gagal${r.spawnError ? ` (${r.spawnError})` : ` (exit ${r.code})`}${tail ? ` — ${tail}` : ""}` }
    }
    return { ok: true, bin }
  }

  const parseEnvInput = (raw: unknown): { ok: true; env?: Record<string, string> } | { ok: false; error: string } => {
    if (raw === undefined) return { ok: true }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "env harus objek {KEY: \"value\"}" }
    const entries = Object.entries(raw as Record<string, unknown>)
    if (entries.length > 50) return { ok: false, error: "env maks. 50 variabel" }
    const env: Record<string, string> = {}
    for (const [k, v] of entries) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) return { ok: false, error: `nama env tidak valid: ${k}` }
      if (typeof v !== "string" || v.length > 500 || /[\n\r]/.test(v)) {
        return { ok: false, error: `nilai env ${k} harus string <=500 karakter tanpa newline` }
      }
      env[k] = v
    }
    return { ok: true, env }
  }

  const sandboxChangedFiles = (sandbox: { dir: string; hashes: Map<string, string> }): string[] => {
    const changed: string[] = []
    const current = new Set<string>()
    for (const rel of listSandboxFiles(sandbox.dir)) {
      current.add(rel)
      const before = sandbox.hashes.get(rel)
      let now: string | undefined
      try {
        now = hashFileSha256(path.join(sandbox.dir, rel))
      } catch {}
      if (before === undefined) changed.push(`added ${rel}`)
      else if (now !== undefined && now !== before) changed.push(`modified ${rel}`)
    }
    for (const rel of sandbox.hashes.keys()) {
      if (!current.has(rel)) changed.push(`deleted ${rel}`)
    }
    return changed.sort()
  }

  /** Matikan sesi + bersihkan sandbox-nya; kembalikan diff sandbox (bila ada). */
  const finishTuiSession = async (session: string): Promise<string[] | undefined> => {
    const meta = state.tuiSessions.get(session)
    await killTuiSession(session, root)
    state.tuiSessions.delete(session)
    if (!meta?.sandbox) return undefined
    await new Promise((r) => setTimeout(r, 200))
    const changed = sandboxChangedFiles(meta.sandbox)
    try {
      fs.rmSync(meta.sandbox.dir, { recursive: true, force: true })
    } catch {}
    return changed
  }

  const discardTuiSession = (session: string) => {
    const meta = state.tuiSessions.get(session)
    state.tuiSessions.delete(session)
    if (meta?.sandbox) {
      try {
        fs.rmSync(meta.sandbox.dir, { recursive: true, force: true })
      } catch {}
    }
  }

  const tuiCapture = async (input: any, ctx: any) => {
    const cols = clampInt(input?.cols, 80, 20, 300)
    const rows = clampInt(input?.rows, 24, 10, 100)
    const waitFor = typeof input?.waitFor === "string" && input.waitFor.length > 0 ? input.waitFor : undefined
    const waitMs = clampInt(input?.waitMs, waitFor ? 15000 : 4000, 100, 30000)
    const pollOpts = {
      pollMs: clampInt(input?.pollMs, 200, 10, 2000),
      adaptive: input?.adaptive === true,
      maxPollMs: clampInt(input?.maxPollMs, 1000, 50, 5000),
    }
    const scrollbackLines = clampInt(input?.scrollbackLines, 0, 0, 10000) ?? 0
    if (cols === undefined || rows === undefined || waitMs === undefined) {
      return jsonResult({ ok: false, session: "", screen: "", error: "cols harus int 20-300, rows int 10-100, waitMs int 100-30000" })
    }
    let session = typeof input?.session === "string" ? input.session : ""
    if (session) {
      if (!state.tuiSessions.has(session)) {
        return jsonResult({ ok: false, session, screen: "", error: `sesi TUI tidak dikenal (hanya sesi yang dibuat builder_tui_capture yang bisa dikendalikan): ${session}` })
      }
    } else {
      const parsedEnv = parseEnvInput(input?.env)
      if (!parsedEnv.ok) return jsonResult({ ok: false, session: "", screen: "", error: parsedEnv.error })
      let command: string[]
      const commandExplicit = Array.isArray(input?.command) && input.command.length > 0
      if (commandExplicit) {
        command = input.command.map((c: unknown) => (typeof c === "string" ? c : ""))
        if (command.some((c: string) => !c || c.length > 500) || command.length > 50) {
          return jsonResult({ ok: false, session: "", screen: "", error: "command harus array string tidak kosong (maks. 50 item)" })
        }
      } else if (fs.existsSync(path.join(root, "go.mod"))) {
        // `go run .` hanya benar bila main package di root. Layout umum
        // cmd/<nama>/main.go harus dirujuk eksplisit — dan biner dist
        // terakhir selalu lebih dulu dipakai bila ada (tanpa ini pane
        // langsung mati sesudah capture pertama di layout cmd/*).
        const packagedBin = findPackageBinary()
        if (packagedBin) {
          command = [packagedBin]
        } else {
          let pkgArg = "."
          try {
            const mains = fs
              .readdirSync(path.join(root, "cmd"), { withFileTypes: true })
              .filter((e) => e.isDirectory() && fs.existsSync(path.join(root, "cmd", e.name, "main.go")))
              .map((e) => e.name)
            if (mains.length === 1) pkgArg = `./cmd/${mains[0]}`
          } catch {}
          command = ["go", "run", pkgArg]
        }
      } else {
        // Default TS/JS: script start/dev dari package.json via package manager lockfile.
        let script: string | undefined
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
          script = ["start", "dev"].find((s) => typeof pkg?.scripts?.[s] === "string" && pkg.scripts[s].trim())
        } catch {}
        if (script) {
          command = [detectPackageManager(root), "run", script]
        } else {
          return jsonResult({
            ok: false,
            session: "",
            screen: "",
            error: "command wajib diisi bila tidak ada go.mod maupun script start/dev di package.json root",
          })
        }
      }
      let sandboxMeta: { dir: string; hashes: Map<string, string> } | undefined
      let sessionCwd = root
      if (input?.sandbox === true || Array.isArray(input?.sandboxFiles)) {
        let configPatch: Record<string, string | number | boolean> | undefined
        if (input?.sandboxConfigPatch !== undefined) {
          const rawPatch = input.sandboxConfigPatch as Record<string, unknown>
          const validPatch =
            rawPatch &&
            typeof rawPatch === "object" &&
            !Array.isArray(rawPatch) &&
            Object.entries(rawPatch).every(
              ([k, v]) =>
                k.split(".").every((s) => /^[A-Za-z0-9_]+$/.test(s)) &&
                (typeof v === "string" || typeof v === "number" || typeof v === "boolean"),
            )
          if (!validPatch) {
            return jsonResult({
              ok: false,
              session: "",
              screen: "",
              error: "sandboxConfigPatch harus objek {path.dotted: skalar} (mis. {\"theme\":\"aurora\"})",
            })
          }
          configPatch = rawPatch as Record<string, string | number | boolean>
        }
        const created = createTuiSandbox(input?.sandboxFiles, configPatch)
        if (!created.ok) return jsonResult({ ok: false, session: "", screen: "", error: created.error })
        sandboxMeta = { dir: created.dir, hashes: created.hashes }
        sessionCwd = created.dir
        if (!commandExplicit) {
          // Pakai biner package terakhir bila ada (dist/build/out);
          // untuk proyek Go tanpa biner, build sekali ke sandbox.
          // Selain itu default `go run .` menunjuk paket di root asli
          // (cwd tetap sandbox): sumber ditemukan lewat modul project,
          // config relatif dibaca/ditulis di sandbox.
          const packagedBin = findPackageBinary()
          if (packagedBin) {
            command = [packagedBin]
          } else if (command[0] === "go" && command[1] === "run") {
            const built = await buildGoBinaryInto(created.dir, ctx?.signal)
            if (!built.ok) {
              try {
                fs.rmSync(created.dir, { recursive: true, force: true })
              } catch {}
              return jsonResult({ ok: false, session: "", screen: "", error: built.error })
            }
            command = [built.bin]
          }
        }
      }
      const started = await startTuiSession({ root: sessionCwd, command, cols, rows, env: parsedEnv.env, signal: ctx?.signal })
      if (!started.ok) {
        if (sandboxMeta) {
          try {
            fs.rmSync(sandboxMeta.dir, { recursive: true, force: true })
          } catch {}
        }
        return jsonResult({ ok: false, session: "", screen: "", error: started.error })
      }
      session = started.session
      state.tuiSessions.set(session, { cols, rows, ...(sandboxMeta ? { sandbox: sandboxMeta } : {}) })
    }
    // Capture lanjutan dengan cols/rows eksplisit me-resize sesi yang ada.
    if (
      typeof input?.session === "string" &&
      input.session &&
      (typeof input?.cols === "number" || typeof input?.rows === "number")
    ) {
      const cur = state.tuiSessions.get(session)
      if (cur) {
        const nc = clampInt(input.cols, cur.cols, 20, 300) ?? cur.cols
        const nr = clampInt(input.rows, cur.rows, 10, 100) ?? cur.rows
        if (nc !== cur.cols || nr !== cur.rows) {
          if (!(await resizeTuiSession(session, nc, nr, root, ctx?.signal))) {
            return jsonResult({ ok: false, session, screen: "", error: `gagal resize sesi TUI ke ${nc}x${nr}` })
          }
          cur.cols = nc
          cur.rows = nr
        }
      }
    }
    const dims = state.tuiSessions.get(session) ?? { cols, rows }
    const sandboxMeta = state.tuiSessions.get(session)?.sandbox
    const color = input?.color === true
    const waited = await waitForScreen(session, root, waitMs, ctx?.signal, undefined, color, waitFor, pollOpts)
    if (waited.error) {
      discardTuiSession(session)
      return jsonResult({ ok: false, session, screen: "", error: waited.error })
    }
    // Polling tetap pane terlihat (murah & stabil); scrollback hanya
    // diambil sekali pada capture final bila diminta.
    let finalScreen = waited.screen
    if (scrollbackLines > 0) {
      const cap = await captureTuiSession(session, root, ctx?.signal, color, { scrollbackLines })
      if (cap.ok) finalScreen = cap.screen
    }
    const screen = color ? stripAnsi(finalScreen) : finalScreen
    const shaped = shapeScreen(finalScreen, color, screenOutputMode(input?.output))
    let stopped = false
    let sandboxChanged: string[] | undefined
    if (input?.stop === true) {
      sandboxChanged = await finishTuiSession(session)
      stopped = true
    }
    // Verifikasi hidup setelah capture (kecuali memang dimatikan atas
    // permintaan): proses TUI bisa berakhir di antara waitFor yang cocok
    // dan hasil ini dibangun — melaporkan "running" untuk sesi yang sudah
    // mati menyesatkan panggilan keys berikutnya (temuan sesi v-tui).
    const sessionAlive = stopped ? false : await hasTuiSession(session, root)
    if (!stopped && !sessionAlive) discardTuiSession(session)
    return jsonResult({
      ok: true,
      session,
      stopped,
      session_alive: sessionAlive,
      state_line: tuiStateLine({ ok: true, stopped: stopped || !sessionAlive, waitForGiven: waitFor !== undefined, conditionMet: waited.conditionMet, screen }),
      cols: dims.cols,
      rows: dims.rows,
      lines: shaped.lines,
      ...(shaped.screen !== undefined ? { screen: shaped.screen } : {}),
      ...(shaped.screen_ansi !== undefined ? { screen_ansi: shaped.screen_ansi } : {}),
      ...(waitFor !== undefined ? { condition_met: waited.conditionMet ?? false } : {}),
      ...(sandboxMeta ? { sandbox_dir: sandboxMeta.dir } : {}),
      ...(sandboxChanged ? { sandbox_changed_files: sandboxChanged } : {}),
      ...(shaped.truncated ? { truncated: true } : {}),
    })
  }

  const tuiKeys = async (input: any, ctx: any) => {
    const session = typeof input?.session === "string" ? input.session : ""
    if (!session || !state.tuiSessions.has(session)) {
      return jsonResult({ ok: false, session, screen: "", error: `sesi TUI tidak dikenal: ${session || "(kosong)"} — buat dulu dengan builder_tui_capture` })
    }
    // Keys: string ("j", "Enter"), objek {key, repeat?, intervalMs?},
    // atau objek {paste: "..."} untuk bracketed paste teks panjang
    // (jalur benar TUI modern; repeat mengulang paste yang sama).
    // Urutan campuran key/paste dipertahankan persis seperti ditulis.
    // Repeat dipecah menjadi event ketukan terpisah (sendTuiKeys).
    type KeySeqItem = { kind: "key"; key: string; delay: number } | { kind: "paste"; text: string }
    const seqItems: KeySeqItem[] = []
    // keyDelayMs: jeda default antar-event untuk panggilan ini
    // (mengalahkan 100ms bawaan; intervalMs per item objek tetap
    // menang untuk item itu). Mencegah rangkaian key cepat
    // ter-coalesce oleh aplikasi pembaca lambat.
    const defaultKeyDelay = clampInt(input?.keyDelayMs, TUI_KEY_DEFAULT_DELAY_MS, 0, 2000) ?? TUI_KEY_DEFAULT_DELAY_MS
    const rawKeys: unknown[] = Array.isArray(input?.keys) ? input.keys : []
    if (rawKeys.length > 50) {
      return jsonResult({ ok: false, session, screen: "", error: "keys maks. 50 item" })
    }
    for (const item of rawKeys) {
      if (typeof item === "string") {
        if (!item || item.length > 100) continue
        seqItems.push({ kind: "key", key: item, delay: defaultKeyDelay })
      } else if (item && typeof item === "object") {
        const o = item as Record<string, unknown>
        const repeat = clampInt(o.repeat, 1, 1, 100) ?? 1
        if (typeof o.paste === "string" && o.paste.length > 0 && o.paste.length <= 100_000) {
          for (let i = 0; i < repeat; i++) seqItems.push({ kind: "paste", text: o.paste })
          continue
        }
        const k = typeof o.key === "string" ? o.key : ""
        if (!k || k.length > 100) continue
        const interval = clampInt(o.intervalMs, defaultKeyDelay, 0, 2000) ?? defaultKeyDelay
        for (let i = 0; i < repeat; i++) {
          seqItems.push({ kind: "key", key: k, delay: interval })
        }
      }
      if (seqItems.length > 200) {
        return jsonResult({ ok: false, session, screen: "", error: "total event key melebihi 200 (setelah repeat)" })
      }
    }
    let mouseEvent: { action: "wheel_up" | "wheel_down" | "click" | "move" | "drag"; x: number; y: number; count: number; button?: "left" | "middle" | "right"; fromX?: number; fromY?: number } | undefined
    if (input?.mouse !== undefined) {
      const m = (input.mouse ?? {}) as Record<string, unknown>
      const action = typeof m.action === "string" ? m.action : ""
      if (action !== "wheel_up" && action !== "wheel_down" && action !== "click" && action !== "move" && action !== "drag") {
        return jsonResult({
          ok: false,
          session,
          screen: "",
          error: 'mouse.action harus "wheel_up", "wheel_down", "click", "move", atau "drag"',
        })
      }
      const buttonRaw = typeof m.button === "string" ? m.button : ""
      if (buttonRaw && buttonRaw !== "left" && buttonRaw !== "middle" && buttonRaw !== "right") {
        return jsonResult({
          ok: false,
          session,
          screen: "",
          error: 'mouse.button harus "left", "middle", atau "right"',
        })
      }
      // Default koordinat = tengah sesi (bukan sudut 1,1): wilayah
      // scroll/hover aplikasi nyata ada di tengah, bukan title bar.
      const dimsNow = state.tuiSessions.get(session) ?? { cols: 80, rows: 24 }
      const centerX = Math.max(1, Math.round(dimsNow.cols / 2))
      const centerY = Math.max(1, Math.round(dimsNow.rows / 2))
      mouseEvent = {
        action,
        x: clampInt(m.x, centerX, 1, 500) ?? centerX,
        y: clampInt(m.y, centerY, 1, 500) ?? centerY,
        count: clampInt(m.count, 1, 1, 50) ?? 1,
        ...(action === "click" || action === "drag" ? { button: (buttonRaw || "left") as "left" | "middle" | "right" } : {}),
        ...(action === "drag"
          ? {
              fromX: clampInt(m.from_x, centerX, 1, 500) ?? centerX,
              fromY: clampInt(m.from_y, centerY, 1, 500) ?? centerY,
            }
          : {}),
      }
    }
    if (!seqItems.length && !mouseEvent && input?.resize === undefined) {
      return jsonResult({ ok: false, session, screen: "", error: "keys tidak kosong (maks. 50 item), atau beri mouse/resize" })
    }
    const waitFor = typeof input?.waitFor === "string" && input.waitFor.length > 0 ? input.waitFor : undefined
    const waitMs = clampInt(input?.waitMs, 800, 0, 60000) ?? 800
    // Settle eksplisit sesudah semua event terkirim, sebelum polling
    // stabilitas dimulai — mencegah capture pertama balapan dengan
    // redraw aplikasi (diagnosis palsu "palette belum berubah").
    const waitAfterKeysMs = clampInt(input?.waitAfterKeysMs, 0, 0, 10000) ?? 0
    const pollOpts = {
      pollMs: clampInt(input?.pollMs, 200, 10, 2000),
      adaptive: input?.adaptive === true,
      maxPollMs: clampInt(input?.maxPollMs, 1000, 50, 5000),
    }
    const color = input?.color === true
    const sandboxMeta = state.tuiSessions.get(session)?.sandbox
    const before = await captureTuiSession(session, root, ctx?.signal, color)
    if (!before.ok) {
      discardTuiSession(session)
      return jsonResult({ ok: false, session, screen: "", error: `${before.error} — sesi mungkin sudah berakhir sejak capture terakhir atau disapu idle-TTL (30 mnt); buat sesi baru dengan builder_tui_capture` })
    }
    if (input?.resize !== undefined) {
      const rz = (input.resize ?? {}) as Record<string, unknown>
      const cur = state.tuiSessions.get(session)
      const nc = clampInt(rz.cols, cur?.cols ?? 80, 20, 300) ?? cur?.cols ?? 80
      const nr = clampInt(rz.rows, cur?.rows ?? 24, 10, 100) ?? cur?.rows ?? 24
      if (!(await resizeTuiSession(session, nc, nr, root, ctx?.signal))) {
        return jsonResult({ ok: false, session, screen: "", error: `gagal resize sesi TUI ke ${nc}x${nr}` })
      }
      if (cur) {
        cur.cols = nc
        cur.rows = nr
      }
    }
    // Eksekusi urutan campuran key/paste apa adanya: key dikirim
    // satu per panggilan melalui sendTuiKeys (jeda antar-item
    // sesuai delay item; paste memakai jeda default sesudahnya).
    let seqFailedItem: KeySeqItem | undefined
    for (let i = 0; i < seqItems.length; i++) {
      const item = seqItems[i]
      const okItem =
        item.kind === "paste"
          ? await pasteTuiText(session, item.text, root, ctx?.signal)
          : await sendTuiKeys(session, [item.key], root, ctx?.signal, [])
      if (!okItem) {
        seqFailedItem = item
        break
      }
      if (i < seqItems.length - 1) {
        const d = item.kind === "paste" ? defaultKeyDelay : item.delay
        if (d > 0) await new Promise((r) => setTimeout(r, Math.min(2000, d)))
      }
    }
    if (seqFailedItem) {
      discardTuiSession(session)
      return jsonResult({
        ok: false,
        session,
        screen: "",
        error:
          seqFailedItem.kind === "paste"
            ? "gagal menempel teks ke sesi tmux (proses TUI mungkin sudah berakhir sejak capture terakhir; buat sesi baru dengan builder_tui_capture)"
            : "gagal mengirim key ke sesi tmux (proses TUI mungkin sudah berakhir sejak capture terakhir; buat sesi baru dengan builder_tui_capture)",
      })
    }
    if (mouseEvent && !(await sendTuiMouse(session, mouseEvent.action, mouseEvent, root, ctx?.signal))) {
      discardTuiSession(session)
      return jsonResult({ ok: false, session, screen: "", error: "gagal mengirim event mouse ke sesi tmux (proses TUI mungkin sudah berakhir sejak capture terakhir; buat sesi baru dengan builder_tui_capture)" })
    }
    if (waitAfterKeysMs > 0 && (seqItems.length || mouseEvent || input?.resize !== undefined)) {
      await new Promise((r) => setTimeout(r, waitAfterKeysMs))
    }
    const waited = await waitForScreen(session, root, waitMs, ctx?.signal, before.screen, color, waitFor, pollOpts)
    if (waited.error) {
      discardTuiSession(session)
      return jsonResult({ ok: false, session, screen: "", error: waited.error })
    }
    const screen = color ? stripAnsi(waited.screen) : waited.screen
    const shaped = shapeScreen(waited.screen, color, screenOutputMode(input?.output))
    const dims = state.tuiSessions.get(session) ?? { cols: 80, rows: 24 }
    let stopped = false
    let sandboxChanged: string[] | undefined
    if (input?.stop === true) {
      sandboxChanged = await finishTuiSession(session)
      stopped = true
    }
    return jsonResult({
      ok: true,
      session,
      stopped,
      state_line: tuiStateLine({ ok: true, stopped, waitForGiven: waitFor !== undefined, conditionMet: waited.conditionMet, screen }),
      cols: dims.cols,
      rows: dims.rows,
      lines: shaped.lines,
      ...(shaped.screen !== undefined ? { screen: shaped.screen } : {}),
      ...(shaped.screen_ansi !== undefined ? { screen_ansi: shaped.screen_ansi } : {}),
      ...(waitFor !== undefined ? { condition_met: waited.conditionMet ?? false } : {}),
      ...(sandboxMeta ? { sandbox_dir: sandboxMeta.dir } : {}),
      ...(mouseEvent ? { mouse: mouseEvent } : {}),
      ...(sandboxChanged ? { sandbox_changed_files: sandboxChanged } : {}),
      ...(shaped.truncated ? { truncated: true } : {}),
    })
  }

  const tuiAudit = async (input: any, ctx: any) => {
    let screenText = typeof input?.screen === "string" ? input.screen : ""
    let cols: number | undefined
    let auditSession = ""
    if (typeof input?.session === "string" && input.session) {
      const session = input.session
      auditSession = session
      if (!state.tuiSessions.has(session)) {
        return jsonResult({ ok: false, issues: [], total_issues: 0, lines: 0, cols: 80, error: `sesi TUI tidak dikenal: ${session}` })
      }
      const cap = await captureTuiSession(session, root, ctx?.signal, true)
      if (!cap.ok) return jsonResult({ ok: false, issues: [], total_issues: 0, lines: 0, cols: 80, error: cap.error })
      screenText = cap.screen
      cols = state.tuiSessions.get(session)?.cols
    }
    if (typeof input?.cols === "number") cols = input.cols
    if (cols === undefined || !Number.isInteger(cols) || cols < 10 || cols > 500) cols = 80
    // Cache audit per sesi: layar identik (hash sama) + cols sama →
    // hasil audit sebelumnya, tanpa audit ulang.
    const auditMeta = auditSession ? state.tuiSessions.get(auditSession) : undefined
    const auditHash = auditMeta ? crypto.createHash("sha256").update(screenText).digest("hex") : ""
    if (auditMeta?.lastAudit && auditMeta.lastAudit.hash === auditHash && auditMeta.lastAudit.cols === cols) {
      const c = auditMeta.lastAudit
      return jsonResult({
        ok: true,
        issues: c.issues.slice(0, 50),
        total_issues: c.total_issues,
        lines: c.lines,
        cols,
        colors: c.colors,
        cached: true,
      })
    }
    const r = auditTuiText(screenText, cols)
    if (auditMeta) {
      auditMeta.lastAudit = {
        hash: auditHash,
        cols,
        issues: r.issues,
        total_issues: r.issues.length,
        lines: r.lines,
        colors: r.colors,
      }
    }
    const output: Record<string, unknown> = {
      ok: true,
      issues: r.issues.slice(0, 50),
      total_issues: r.issues.length,
      lines: r.lines,
      cols,
      colors: r.colors,
    }
    if (r.issues.length > 50) output.truncated = true
    return jsonResult(output)
  }

  const tuiRender = async (input: any, ctx: any) => {
    let screenText = typeof input?.screen === "string" ? input.screen : ""
    if (typeof input?.session === "string" && input.session) {
      const session = input.session
      if (!state.tuiSessions.has(session)) {
        return jsonResult({ ok: false, html: "", error: `sesi TUI tidak dikenal: ${session}` })
      }
      const cap = await captureTuiSession(session, root, ctx?.signal, true)
      if (!cap.ok) return jsonResult({ ok: false, html: "", error: cap.error })
      screenText = cap.screen
    }
    if (!screenText) {
      return jsonResult({ ok: false, html: "", error: "screen kosong — beri screen (teks/ANSI) atau session yang hidup" })
    }
    const capped = screenText.slice(0, 200000)
    const html = renderTuiHtml(capped, { title: typeof input?.title === "string" ? input.title : undefined })
    return jsonResult({
      ok: true,
      html,
      ...(capped.length < screenText.length ? { truncated: true } : {}),
    })
  }

  const tuiGradient = async (input: any) => {
    const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "")
    const text = typeof input?.text === "string" ? input.text : ""
    if (!text.trim()) {
      return jsonResult({ ok: false, ansi: "", plain: "", error: "text wajib diisi dan tidak boleh kosong" })
    }
    if (text.length > 2000) {
      return jsonResult({ ok: false, ansi: "", plain: "", error: "text terlalu panjang (maks. 2000 karakter)" })
    }
    const strList = (v: unknown): string[] | undefined =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined
    const direction = str(input?.direction) || undefined
    if (direction && direction !== "horizontal" && direction !== "vertical" && direction !== "diagonal") {
      return jsonResult({ ok: false, ansi: "", plain: "", error: 'direction harus "horizontal", "vertical", atau "diagonal"' })
    }
    const mode = str(input?.mode) || undefined
    if (mode && mode !== "truecolor" && mode !== "256") {
      return jsonResult({ ok: false, ansi: "", plain: "", error: 'mode harus "truecolor" atau "256"' })
    }
    let ansi: string
    try {
      ansi = gradientText(text, {
        from: str(input?.from) || undefined,
        to: str(input?.to) || undefined,
        stops: strList(input?.stops),
        preset: str(input?.preset) || undefined,
        direction: direction as "horizontal" | "vertical" | "diagonal" | undefined,
        mode: mode as "truecolor" | "256" | undefined,
        background: input?.background === true,
      })
    } catch (err) {
      return jsonResult({ ok: false, ansi: "", plain: "", error: (err as Error).message })
    }
    const output: Record<string, unknown> = {
      ok: true,
      ansi,
      plain: stripAnsi(text),
      html: renderTuiHtml(ansi, { title: str(input?.title) || "TUI Gradient" }),
      colors: ansiColorStats(ansi),
    }
    if (input?.language === "go") {
      output.snippet_go = gradientGoSnippet()
      output.presets = Object.keys(GRADIENT_PRESETS)
    }
    return jsonResult(output)
  }

  const screenshotScreenText = async (
    screenText: string,
    outAbs: string,
    opts: { width: number; height: number; title?: string; signal?: AbortSignal },
  ): Promise<{ ok: boolean; error?: string }> => {
    const htmlPath = path.join(os.tmpdir(), `builder-tui-shot-${crypto.randomBytes(6).toString("hex")}.html`)
    try {
      fs.mkdirSync(path.dirname(outAbs), { recursive: true })
      fs.writeFileSync(htmlPath, renderTuiHtml(screenText.slice(0, 200000), { title: opts.title }), "utf8")
      const shot = await takeScreenshot({
        url: pathToFileURL(htmlPath).href,
        outFile: outAbs,
        width: opts.width,
        height: opts.height,
        timeoutMs: options.screenshotTimeoutMs,
        browserPath: options.browserPath,
        helperPath: options.vpandaHelperPath,
        signal: opts.signal,
      })
      return shot.ok ? { ok: true } : { ok: false, error: shot.error ?? "screenshot gagal" }
    } catch (err) {
      return { ok: false, error: (err as Error).message }
    } finally {
      try {
        fs.unlinkSync(htmlPath)
      } catch {}
    }
  }

  const tuiScreenshot = async (input: any, ctx: any) => {
    let screenText = typeof input?.screen === "string" ? input.screen : ""
    let sessionName = ""
    if (typeof input?.session === "string" && input.session) {
      sessionName = input.session
      if (!state.tuiSessions.has(sessionName)) {
        return jsonResult({ ok: false, file: "", error: `sesi TUI tidak dikenal: ${sessionName}` })
      }
      const cap = await captureTuiSession(sessionName, root, ctx?.signal, true)
      if (!cap.ok) return jsonResult({ ok: false, file: "", error: cap.error })
      screenText = cap.screen
    }
    if (!screenText) {
      return jsonResult({ ok: false, file: "", error: "screen kosong — beri screen (teks/ANSI) atau session yang hidup" })
    }
    const plain = stripAnsi(screenText)
    const lines = plain.split("\n")
    const colsDetected = Math.max(1, ...lines.map((l) => displayWidth(l)))
    let outAbs: string
    if (typeof input?.outFile === "string" && input.outFile.trim()) {
      const resolved = resolveInsideProject(root, input.outFile.trim())
      if (!resolved.ok) return jsonResult({ ok: false, file: "", error: `outFile di luar proyek: ${input.outFile}` })
      outAbs = resolved.abs.toLowerCase().endsWith(".png") ? resolved.abs : `${resolved.abs}.png`
    } else {
      outAbs = path.join(os.tmpdir(), `builder-tui-${crypto.randomBytes(4).toString("hex")}.png`)
    }
    const { width, height } = clampScreenshotSize(
      clampInt(input?.width, Math.min(2400, colsDetected * 9 + 48), 240, 3000) ?? 800,
      clampInt(input?.height, Math.min(2000, lines.length * 21 + 48), 200, 2400) ?? 600,
    )
    // Cache screenshot per sesi: layar polos identik dengan screenshot
    // terakhir sesi ini → pakai file yang sama (tanpa render ulang),
    // kecuali pemanggil meminta compare atau outFile eksplisit.
    if (sessionName && input?.compare !== true && typeof input?.outFile !== "string") {
      const prev = state.tuiShots.get(sessionName)
      if (prev && prev.plain === plain && prev.width !== undefined && prev.height !== undefined && fs.existsSync(prev.file)) {
        return jsonResult({ ok: true, file: prev.file, width: prev.width, height: prev.height, cols: prev.cols ?? colsDetected, lines: lines.length, cached: true })
      }
    }
    const shot = await screenshotScreenText(screenText, outAbs, {
      width,
      height,
      title: typeof input?.title === "string" ? input.title : undefined,
      signal: ctx?.signal,
    })
    if (!shot.ok) return jsonResult({ ok: false, file: outAbs, error: shot.error ?? "screenshot gagal" })

    const output: Record<string, unknown> = {
      ok: true,
      file: outAbs,
      width,
      height,
      cols: colsDetected,
      lines: lines.length,
    }
    if (sessionName) {
      if (input?.compare === true) {
        const prev = state.tuiShots.get(sessionName)
        if (prev) {
          const prevLines = prev.plain.split("\n")
          const maxLines = Math.max(prevLines.length, lines.length)
          let changedLines = 0
          let changedCells = 0
          for (let i = 0; i < maxLines; i++) {
            const a = [...(prevLines[i] ?? "")]
            const b = [...(lines[i] ?? "")]
            if ((prevLines[i] ?? "") !== (lines[i] ?? "")) changedLines++
            const maxCells = Math.max(a.length, b.length)
            for (let j = 0; j < maxCells; j++) if (a[j] !== b[j]) changedCells++
          }
          output.previous_file = prev.file
          output.changed_lines = changedLines
          output.changed_cells = changedCells
          output.lines_before = prevLines.length
        } else {
          output.compare_available = false
        }
      }
      state.tuiShots.set(sessionName, { file: outAbs, plain, width, height, cols: colsDetected })
    }
    return jsonResult(output)
  }

  const tuiMatrixTool = async (input: any, ctx: any) => {
    const parseRes = (res: any): any => {
      try {
        return typeof res?.content === "string" ? JSON.parse(res.content) : res?.output
      } catch {
        return { ok: false, error: "hasil tool internal tidak bisa diparse" }
      }
    }
    type ThemeSpec = { name: string; env?: Record<string, string>; configPatch?: Record<string, string | number | boolean> }
    const themes: ThemeSpec[] = []
    const rawThemes: unknown[] = Array.isArray(input?.themes) && input.themes.length ? input.themes : [{ name: "default" }]
    if (rawThemes.length > 6) return jsonResult({ ok: false, rows: [], error: "themes maks. 6 entri" })
    for (const t of rawThemes) {
      if (typeof t === "string" && t.trim()) {
        themes.push({ name: t.trim() })
        continue
      }
      if (!t || typeof t !== "object" || Array.isArray(t)) return jsonResult({ ok: false, rows: [], error: "themes harus string atau objek {name, env?, configPatch?}" })
      const o = t as Record<string, unknown>
      const name = typeof o.name === "string" && o.name.trim() ? o.name.trim() : ""
      if (!name) return jsonResult({ ok: false, rows: [], error: "tiap tema butuh name" })
      const envParsed = parseEnvInput(o.env)
      if (!envParsed.ok) return jsonResult({ ok: false, rows: [], error: `tema ${name}: ${envParsed.error}` })
      let configPatch: ThemeSpec["configPatch"]
      if (o.configPatch !== undefined) {
        const cp = o.configPatch as Record<string, unknown>
        const valid =
          cp &&
          typeof cp === "object" &&
          !Array.isArray(cp) &&
          Object.entries(cp).every(
            ([k, v]) =>
              k.split(".").every((s) => /^[A-Za-z0-9_]+$/.test(s)) &&
              (typeof v === "string" || typeof v === "number" || typeof v === "boolean"),
          )
        if (!valid) return jsonResult({ ok: false, rows: [], error: `tema ${name}: configPatch tidak valid` })
        configPatch = cp as Record<string, string | number | boolean>
      }
      themes.push({ name, env: envParsed.env, configPatch })
    }
    const rawSizes: unknown[] = Array.isArray(input?.sizes) && input.sizes.length ? input.sizes : [{ cols: 80, rows: 24 }]
    if (rawSizes.length > 6) return jsonResult({ ok: false, rows: [], error: "sizes maks. 6 entri" })
    const sizes = rawSizes.map((s) => {
      const o = (s ?? {}) as Record<string, unknown>
      return {
        cols: clampInt(o.cols, 80, 20, 500) ?? 80,
        rows: clampInt(o.rows, 24, 10, 300) ?? 24,
      }
    })
    const rawScenarios: unknown[] = Array.isArray(input?.scenarios) && input.scenarios.length ? input.scenarios : [{}]
    if (rawScenarios.length > 4) return jsonResult({ ok: false, rows: [], error: "scenarios maks. 4 entri" })
    const scenarios = rawScenarios.map((s, i) => {
      const o = (s ?? {}) as Record<string, unknown>
      return {
        name: typeof o.name === "string" && o.name.trim() ? o.name.trim() : `scenario-${i + 1}`,
        keys: o.keys,
        mouse: o.mouse,
        waitFor: typeof o.waitFor === "string" && o.waitFor ? o.waitFor : undefined,
      }
    })
    const totalCells = themes.length * sizes.length * scenarios.length
    if (totalCells > 24) {
      return jsonResult({ ok: false, rows: [], error: `matriks terlalu besar: ${themes.length}x${sizes.length}x${scenarios.length} = ${totalCells} sel (maks. 24)` })
    }
    let goldenAbs: string | undefined
    if (typeof input?.goldenDir === "string" && input.goldenDir.trim()) {
      const resolvedGolden = resolveInsideProject(root, input.goldenDir.trim())
      if (!resolvedGolden.ok) return jsonResult({ ok: false, rows: [], error: `goldenDir di luar proyek: ${input.goldenDir}` })
      goldenAbs = resolvedGolden.abs
      fs.mkdirSync(goldenAbs, { recursive: true })
    }
    const wantScreenshot = input?.screenshot === true
    const rowsOut: Record<string, unknown>[] = []
    let failures = 0
    for (const theme of themes) {
      for (const size of sizes) {
        for (let si = 0; si < scenarios.length; si++) {
          const scenario = scenarios[si]
          const row: Record<string, unknown> = {
            theme: theme.name,
            cols: size.cols,
            rows: size.rows,
            scenario: scenario.name,
          }
          let session = ""
          try {
            const mergedEnv = { ...(parseEnvInput(input?.env).ok ? (parseEnvInput(input?.env) as { env?: Record<string, string> }).env : undefined), ...theme.env }
            // App yang butuh waktu start (compile/fetch pertama) bisa
            // membuat pane mati sesaat saat capture pertama — retry
            // start sekali sebelum menyerah, dan beri wait yang lebih
            // longgar secara default khusus matrix.
            let startParsed: any
            for (let attempt = 0; attempt < 2; attempt++) {
              startParsed = parseRes(
                await tuiCapture(
                  {
                    command: input?.command,
                    cols: size.cols,
                    rows: size.rows,
                    waitMs: input?.waitMs ?? 15000,
                    waitFor: scenario.waitFor,
                    pollMs: 50,
                    adaptive: true,
                    maxPollMs: 1000,
                    color: true,
                    env: Object.keys(mergedEnv).length ? mergedEnv : undefined,
                    sandbox: theme.configPatch !== undefined || input?.sandbox === true,
                    sandboxFiles: input?.sandboxFiles,
                    sandboxConfigPatch: theme.configPatch,
                  },
                  ctx,
                ),
              )
              if (startParsed?.ok) break
              if (attempt === 0 && /tidak ada lagi|tidak dikenal/.test(String(startParsed?.error ?? ""))) {
                await new Promise((r) => setTimeout(r, 500))
                continue
              }
              break
            }
            if (!startParsed?.ok) {
              row.ok = false
              row.error = `start: ${String(startParsed?.error ?? "capture awal gagal")}`
              failures++
              rowsOut.push(row)
              continue
            }
            session = String(startParsed.session ?? "")
            let ansi = String(startParsed.screen_ansi ?? startParsed.screen ?? "")
            if (scenario.keys !== undefined || scenario.mouse !== undefined) {
              const keysParsed = parseRes(
                await tuiKeys(
                  { session, keys: scenario.keys, mouse: scenario.mouse, waitFor: scenario.waitFor, waitMs: input?.waitMs, color: true, pollMs: 50, adaptive: true, maxPollMs: 1000 },
                  ctx,
                ),
              )
              if (!keysParsed?.ok) {
                row.ok = false
                row.error = `keys: ${String(keysParsed?.error ?? "keys/mouse gagal")}`
                failures++
                rowsOut.push(row)
                continue
              }
              ansi = String(keysParsed.screen_ansi ?? keysParsed.screen ?? ansi)
            }
            const plain = stripAnsi(ansi)
            const audit = auditTuiText(ansi, size.cols)
            const overflows = audit.issues.filter((i) => i.type === "overflow")
            row.ansi_bytes = Buffer.byteLength(ansi, "utf8")
            row.overflow_issues = overflows.length
            row.wide_lines = overflows.map((o) => o.line)
            row.ok = overflows.length === 0
            if (!row.ok) failures++
            if (wantScreenshot) {
              const colsDetected = Math.max(1, ...plain.split("\n").map((l) => displayWidth(l)))
              const shotAbs = goldenAbs
                ? path.join(goldenAbs, `${theme.name}-${size.cols}x${size.rows}-${si + 1}.png`)
                : path.join(os.tmpdir(), `builder-tui-matrix-${crypto.randomBytes(4).toString("hex")}.png`)
              const goldenBefore = goldenAbs && fs.existsSync(shotAbs) ? fs.readFileSync(shotAbs) : undefined
              const shot = await screenshotScreenText(ansi, shotAbs, {
                width: Math.min(2400, colsDetected * 9 + 48),
                height: Math.min(2000, plain.split("\n").length * 21 + 48),
                title: `${theme.name} ${size.cols}x${size.rows}`,
                signal: ctx?.signal,
              })
              if (shot.ok) {
                row.screenshot = shotAbs
                if (goldenBefore) {
                  const afterBytes = fs.readFileSync(shotAbs)
                  row.golden_match = afterBytes.equals(goldenBefore)
                  if (!row.golden_match) row.ok = false
                }
              } else {
                row.screenshot_error = shot.error ?? "screenshot gagal"
              }
            }
            rowsOut.push(row)
          } catch (err) {
            row.ok = false
            row.error = (err as Error).message
            failures++
            rowsOut.push(row)
          } finally {
            if (session) {
              try {
                await tuiCapture({ session, stop: true }, ctx)
              } catch {}
            }
          }
        }
      }
    }
    return jsonResult({ ok: failures === 0, cells: rowsOut.length, failures, rows: rowsOut })
  }

  // Gerbang slop opt-in untuk Studio: pencegahan berarti HASIL studio
  // gagal dan langkah build opsional ditahan — tidak pernah mengubah
  // file sumber. Perbaikan selalu berupa saran untuk diputuskan pemanggil.
  const SLOP_SUGGESTIONS: Record<string, string> = {
    purple_blue_gradient: "Ganti gradien ungu-biru generik dengan warna solid atau palet merek yang disengaja; gradien hanya untuk satu aksen bila benar-benar perlu",
    emoji_icon: "Ganti emoji dekoratif dengan ikon bergambar yang konsisten dari satu library ikon",
    emoji_heavy: "Ganti emoji dekoratif dengan ikon bergambar yang konsisten dari satu library ikon",
    placeholder_copy: "Ganti copy placeholder dengan teks produk nyata yang spesifik",
    generic_ai_copy: "Tulis ulang copy dengan suara produk sendiri; buang frasa marketing generik khas AI",
    generic_app_name: "Beri app_name nama produk nyata, bukan nama template",
    default_ai_font: "Pilih pasangan font display/body yang berkarakter, atau pakai font default semata secara sadar sebagai keputusan desain",
    gradient_text: "Gunakan warna teks solid agar terbaca; batasi gradien teks pada judul yang benar-benar perlu aksen",
    decorative_blur_blob: "Hapus blob blur dekoratif; bangun kedalaman lewat hierarki, spacing, dan border",
    glassmorphism_heavy: "Batasi glassmorphism pada elemen penting saja; permukaan lain gunakan warna solid",
    uniform_radius: "Variasikan radius menurut hierarki komponen, bukan satu radius untuk semua permukaan",
    identical_card_grid: "Variasikan struktur kartu (penekanan, ukuran, konten) agar tidak terasa grid template identik",
    centered_hero: "Pertimbangkan komposisi hero yang tidak selalu terpusat; gunakan asimetri yang disengaja bila cocok",
    border_heavy: "Kurangi border kotak di konten utama; pakai spacing dan tipografi untuk hierarki",
    gradient_heavy: "Batasi gradien pada satu aksen yang disengaja, bukan di semua heading/elemen",
  }
  const slopSuggestionFor = (type: string, message?: string): string =>
    SLOP_SUGGESTIONS[type] ?? (message ? `Tindaklanjuti pesan audit: ${message}` : "Tinjau elemen ini secara manual sebelum melanjutkan")
  const normalizeSlopIssues = (rawIssues: unknown, sourceLabel: string) => {
    if (!Array.isArray(rawIssues)) return []
    return rawIssues.slice(0, 20).map((raw: any) => {
      const type = typeof raw?.type === "string" && raw.type ? raw.type : "unknown"
      const severity = raw?.severity === "low" || raw?.severity === "medium" || raw?.severity === "high" ? raw.severity : undefined
      return {
        source: sourceLabel,
        ...(typeof raw?.file === "string" ? { file: raw.file } : {}),
        ...(typeof raw?.line === "number" ? { line: raw.line } : {}),
        type,
        ...(severity ? { severity } : {}),
        ...(typeof raw?.message === "string" && raw.message ? { message: raw.message } : {}),
        suggestion: slopSuggestionFor(type, typeof raw?.message === "string" ? raw.message : undefined),
      }
    })
  }
  const parseSlopGateOpts = (input: any) => ({
    failOnSlop: input?.failOnSlop === true,
    slopThreshold: input?.slopThreshold === "low" ? "low" : "medium",
    knownSlopFailures: Array.isArray(input?.knownSlopFailures)
      ? input.knownSlopFailures.map((k: unknown) => String(k).trim()).filter(Boolean).slice(0, 500)
      : [],
    acceptKnownSlop: input?.acceptKnownSlop === true,
  })
  const evaluateSlopGate = (
    issues: any[],
    opts: { failOnSlop: boolean; slopThreshold: string; knownSlopFailures?: string[]; acceptKnownSlop?: boolean },
  ) => {
    const rank = (s?: string) => (s === "high" ? 3 : s === "low" ? 1 : 2) // severity hilang (rendered web) = medium
    const want = opts.slopThreshold === "low" ? 1 : 2
    const atOrAbove = issues.filter((i) => rank(i.severity) >= want)
    const knownSet = new Set((opts.knownSlopFailures ?? []).map((k) => k.trim()).filter(Boolean))
    const keyOf = (i: any) => `${i.type}|${typeof i.file === "string" ? i.file : ""}`
    const known = atOrAbove.filter((i) => knownSet.has(keyOf(i)))
    const fresh = atOrAbove.filter((i) => !knownSet.has(keyOf(i)))
    // Baseline yang diketahui tidak pernah dilaporkan clean: tanpa
    // penerimaan eksplisit ia tetap memicu gerbang; dengan penerimaan,
    // verdict-nya passed_with_known_failures (ok tetap false di pemanggil).
    const triggered = opts.failOnSlop && (fresh.length > 0 || (known.length > 0 && opts.acceptKnownSlop !== true))
    const verdict = !opts.failOnSlop
      ? "not_gated"
      : fresh.length > 0
        ? "fail"
        : known.length > 0
          ? opts.acceptKnownSlop === true
            ? "passed_with_known_failures"
            : "fail"
          : "pass"
    return {
      enabled: opts.failOnSlop,
      threshold: opts.slopThreshold,
      triggered,
      verdict,
      counts: {
        considered: issues.length,
        at_or_above_threshold: atOrAbove.length,
        known_failures: known.length,
        new_failures: fresh.length,
      },
      suggestions: issues.slice(0, 20),
    }
  }

  // TUI Studio: satu alur orkestrasi di atas tool tui yang sudah ada —
  // deteksi preset bahasa (umum saja) atau command eksplisit → capture
  // → audit → keys opsional → screenshot → matrix opsional → laporan.
  const tuiStudio = async (input: any, ctx: any) => {
    const parseRes = (res: any): any => {
      try {
        return typeof res?.content === "string" ? JSON.parse(res.content) : res?.output
      } catch {
        return { ok: false, error: "hasil tool internal tidak bisa diparse" }
      }
    }
    const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "")
    let dirAbs = root
    if (str(input?.dir)) {
      const resolved = resolveInsideProject(root, str(input.dir))
      if (!resolved.ok) return jsonResult({ ok: false, error: `dir di luar proyek: ${input.dir}` })
      dirAbs = resolved.abs
    }
    const explicit = Array.isArray(input?.command) && input.command.length > 0
    let command: string[] | undefined
    if (explicit) {
      const parsedCommand: string[] = input.command.map((c: unknown) => (typeof c === "string" ? c : ""))
      command = parsedCommand
      if (parsedCommand.some((c: string) => !c || c.length > 500) || parsedCommand.length > 50) {
        return jsonResult({ ok: false, error: "command harus array string tidak kosong (maks. 50 item)" })
      }
    }
    const langReqRaw = str(input?.lang).toLowerCase()
    const det = detectTuiPreset(dirAbs, langReqRaw || "auto")
    if (!command && dirAbs !== root) {
      return jsonResult({
        ok: false,
        lang: langReqRaw || "auto",
        candidates: det.candidates,
        error: "dir bukan root proyek: sesi TUI berjalan di root proyek — beri command eksplisit yang relatif terhadap root, atau jalankan studio dari root proyek",
      })
    }
    if (!command) command = det.preset?.command
    const lang = det.preset?.lang ?? (explicit ? (langReqRaw && langReqRaw !== "auto" ? langReqRaw : "custom") : undefined)
    if (!command) {
      return jsonResult({
        ok: false,
        lang: langReqRaw || "auto",
        candidates: det.candidates,
        error: det.error ?? "preset bahasa tidak terdeteksi — beri command eksplisit",
      })
    }
    const cols = clampInt(input?.cols, 80, 20, 300) ?? 80
    const rows = clampInt(input?.rows, 24, 10, 100) ?? 24
    const waitMs = clampInt(input?.waitMs, 10000, 100, 30000) ?? 10000
    const waitFor = typeof input?.waitFor === "string" && input.waitFor.length > 0 ? input.waitFor : undefined
    const slopGateOpts = parseSlopGateOpts(input)
    const outputMode = screenOutputMode(input?.output)
    const hasSteps = input?.steps !== undefined
    let steps: Array<Record<string, unknown>> = []
    if (hasSteps) {
      const rawSteps: unknown = input.steps
      if (
        !Array.isArray(rawSteps) ||
        rawSteps.length < 1 ||
        rawSteps.length > 20 ||
        rawSteps.some((s) => !s || typeof s !== "object" || Array.isArray(s))
      ) {
        return jsonResult({ ok: false, error: "steps harus array 1-20 objek langkah {label?, keys?, mouse?, resize?, waitFor?, waitMs?, screenshot?}" })
      }
      if (input?.keys !== undefined || input?.mouse !== undefined) {
        return jsonResult({ ok: false, error: "steps dan keys/mouse top-level tidak boleh bersamaan — pilih satu jalur (steps untuk sesi persisten multi-capture)" })
      }
      steps = rawSteps as Array<Record<string, unknown>>
    }

    const started = parseRes(
      await tuiCapture({ command, cols, rows, waitMs, waitFor, color: true, env: input?.env, pollMs: 50, adaptive: true, maxPollMs: 1000 }, ctx),
    )
    if (!started?.ok) {
      return jsonResult({
        ok: false,
        lang,
        preset_source: det.preset?.source,
        command,
        candidates: det.candidates,
        error: `start: ${String(started?.error ?? "capture awal gagal")}`,
      })
    }
    const session = String(started.session ?? "")
    let ansi = String(started.screen_ansi ?? started.screen ?? "")
    let curCols = cols
    let curRows = rows
    let failures = 0
    let keysError: string | undefined
    let stepResults: Array<Record<string, unknown>> | undefined
    try {
      if (hasSteps) {
        // Sesi persisten multi-capture: tiap langkah dijalankan pada
        // proses yang sama (capture → events/resize → tunggu →
        // capture), jadi transisi A→B→A dan on_resize bisa diverifikasi
        // dalam satu run. Berhenti pada langkah gagal pertama.
        stepResults = []
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i]
          const labelRaw = typeof step.label === "string" ? step.label.trim().slice(0, 80) : ""
          const label = labelRaw || undefined
          const stepWaitMs = clampInt(step.waitMs, waitMs, 100, 30000) ?? waitMs
          const stepRes = parseRes(
            await tuiKeys(
              {
                session,
                keys: step.keys,
                mouse: step.mouse,
                resize: step.resize,
                waitFor: typeof step.waitFor === "string" && step.waitFor.length > 0 ? step.waitFor : undefined,
                waitMs: stepWaitMs,
                color: true,
                keyDelayMs: input?.keyDelayMs,
                waitAfterKeysMs: input?.waitAfterKeysMs,
                pollMs: 50,
                adaptive: true,
                maxPollMs: 1000,
              },
              ctx,
            ),
          )
          if (!stepRes?.ok) {
            failures++
            keysError = String(stepRes?.error ?? "langkah gagal")
            stepResults.push({ index: i, ...(label ? { label } : {}), ok: false, error: keysError })
            break
          }
          ansi = String(stepRes.screen_ansi ?? stepRes.screen ?? ansi)
          if (typeof stepRes.cols === "number") curCols = stepRes.cols
          if (typeof stepRes.rows === "number") curRows = stepRes.rows
          const stepOut: Record<string, unknown> = {
            index: i,
            ...(label ? { label } : {}),
            ok: true,
            cols: curCols,
            rows: curRows,
            ...(stepRes.condition_met !== undefined ? { condition_met: stepRes.condition_met } : {}),
          }
          if (outputMode === "lines") {
            stepOut.lines = stripAnsi(ansi).split("\n").length
          } else {
            stepOut.screen = stripAnsi(ansi).slice(0, 2000)
          }
          if (step.screenshot === true) {
            const plainStep = stripAnsi(ansi)
            const colsDetectedStep = Math.max(1, ...plainStep.split("\n").map((l) => displayWidth(l)))
            const shotAbsStep = path.join(os.tmpdir(), `builder-tui-studio-step-${crypto.randomBytes(4).toString("hex")}.png`)
            const shotStep = await screenshotScreenText(ansi, shotAbsStep, {
              width: Math.min(2400, colsDetectedStep * 9 + 48),
              height: Math.min(2000, plainStep.split("\n").length * 21 + 48),
              title: `TUI Studio step ${i} ${label ?? ""} ${curCols}x${curRows}`.trim(),
              signal: ctx?.signal,
            })
            if (shotStep.ok) stepOut.screenshot = shotAbsStep
            else stepOut.screenshot_error = shotStep.error ?? "screenshot langkah gagal"
          }
          stepResults.push(stepOut)
        }
      } else if (input?.keys !== undefined || input?.mouse !== undefined) {
        const keysParsed = parseRes(
          await tuiKeys(
            {
              session,
              keys: input.keys,
              mouse: input.mouse,
              waitFor,
              waitMs: input?.waitMs,
              color: true,
              keyDelayMs: input?.keyDelayMs,
              waitAfterKeysMs: input?.waitAfterKeysMs,
              pollMs: 50,
              adaptive: true,
              maxPollMs: 1000,
            },
            ctx,
          ),
        )
        if (!keysParsed?.ok) {
          keysError = String(keysParsed?.error ?? "keys/mouse gagal")
          failures++
        } else {
          ansi = String(keysParsed.screen_ansi ?? keysParsed.screen ?? ansi)
        }
      }
      const audit = auditTuiText(ansi, curCols)
      if (audit.issues.some((i) => i.severity === "high")) failures++

      let screenshot: string | undefined
      let screenshotError: string | undefined
      if (input?.screenshot !== false) {
        const plain = stripAnsi(ansi)
        const colsDetected = Math.max(1, ...plain.split("\n").map((l) => displayWidth(l)))
        const shotAbs = path.join(os.tmpdir(), `builder-tui-studio-${crypto.randomBytes(4).toString("hex")}.png`)
        const shot = await screenshotScreenText(ansi, shotAbs, {
          width: Math.min(2400, colsDetected * 9 + 48),
          height: Math.min(2000, plain.split("\n").length * 21 + 48),
          title: `TUI Studio ${lang} ${curCols}x${curRows}`,
          signal: ctx?.signal,
        })
        if (shot.ok) screenshot = shotAbs
        else screenshotError = shot.error ?? "screenshot gagal"
      }

      let matrix: Record<string, unknown> | undefined
      const wantMatrix = input?.matrix === true || Array.isArray(input?.sizes) || Array.isArray(input?.themes)
      if (wantMatrix) {
        const m = parseRes(
          await tuiMatrixTool(
            {
              command,
              sizes: input?.sizes,
              themes: input?.themes,
              scenarios: [{ keys: input?.keys, mouse: input?.mouse, waitFor }],
              screenshot: input?.screenshot !== false,
              goldenDir: input?.goldenDir,
              env: input?.env,
              waitMs: input?.waitMs,
            },
            ctx,
          ),
        )
        matrix = { cells: m?.cells ?? 0, failures: m?.failures ?? 1, rows: Array.isArray(m?.rows) ? m.rows : [] }
        if (typeof m?.error === "string" && m.error) keysError = keysError ?? m.error
        failures += typeof m?.failures === "number" ? m.failures : 1
      }

      const keep = input?.keepSession === true
      const slopScreen = tuiSlopMetrics(ansi)
      const slopSource = scanTuiSourceSlop(dirAbs)
      const slopIssues = [
        ...normalizeSlopIssues(slopScreen.issues, "screen"),
        ...normalizeSlopIssues(slopSource.issues, "source"),
      ]
      const slopGate = evaluateSlopGate(slopIssues, slopGateOpts)
      if (slopGate.triggered || slopGate.verdict === "passed_with_known_failures") failures++
      // Matikan sesi secara terverifikasi sebelum hasil dibangun agar
      // `stopped` melaporkan bukti, bukan asumsi dari finally
      // best-effort yang hasilnya tidak pernah terbaca pemanggil.
      let stopped = false
      if (!keep) {
        const stopRes = parseRes(await tuiCapture({ session, stop: true }, ctx))
        stopped = stopRes?.stopped === true
      }
      return jsonResult({
        ok: failures === 0,
        state_line: failures === 0 ? "● pass — audit bersih, tanpa kegagalan" : `△ issues — ${failures} kegagalan (lihat audit/slop di hasil ini)`,
        lang,
        preset_source: det.preset?.source,
        command,
        candidates: det.candidates,
        session: keep ? session : undefined,
        session_kept: keep,
        stopped,
        cols: curCols,
        rows: curRows,
        ...(outputMode === "lines" ? { lines: audit.lines } : { screen: stripAnsi(ansi).slice(0, 2000) }),
        ...(stepResults ? { steps: stepResults } : {}),
        audit: { issues: audit.issues.slice(0, 20), total_issues: audit.issues.length, lines: audit.lines, cols: curCols, colors: audit.colors },
        ...(keysError ? { keys_error: keysError } : {}),
        ...(screenshot ? { screenshot } : {}),
        ...(screenshotError ? { screenshot_error: screenshotError } : {}),
        ...(matrix ? { matrix } : {}),
        slop: {
          screen: slopScreen,
          source: { issues: slopSource.issues.slice(0, 20), total: slopSource.issues.length, ...(slopSource.truncated ? { truncated: true } : {}) },
        },
        ...(slopIssues.length || slopGateOpts.failOnSlop ? { slop_gate: slopGate } : {}),
        ...(failures > 0 ? { failures } : {}),
      })
    } finally {
      if (input?.keepSession !== true) {
        try {
          await tuiCapture({ session, stop: true }, ctx)
        } catch {}
      }
    }
  }

  // Web Studio: orkestrasi preview → screenshot → audit → build opsional
  // di atas tool internal yang sudah ada. Audit yang error (mis. browser
  // tidak ada) dicatat per audit dan membuat ok:false secara jujur;
  // TEMUAN audit (issues) tidak membalik ok — itu isi laporannya.
  const webStudio = async (input: any, ctx: any) => {
    const parseRes = (res: any): any => {
      try {
        return typeof res?.content === "string" ? JSON.parse(res.content) : res?.output
      } catch {
        return { ok: false, error: "hasil tool internal tidak bisa diparse" }
      }
    }
    const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "")
    const absUrl = /^https?:\/\//i.test(str(input?.url)) ? str(input.url) : undefined
    let previewInfo: any
    if (!absUrl || input?.preview === true) {
      previewInfo = parseRes(await preview({ port: input?.port }, ctx))
    }
    const base = typeof previewInfo?.url === "string" ? previewInfo.url : undefined
    const routeRaw = str(input?.route)
    let url: string | undefined
    if (absUrl) url = routeRaw ? (resolveTargetUrl(state, { route: routeRaw }, absUrl) ?? absUrl) : absUrl
    else if (base) url = resolveTargetUrl(state, { route: routeRaw || undefined }, base) ?? base
    if (!url) {
      return jsonResult({
        ok: false,
        url: "",
        audits: {},
        errors: [String(previewInfo?.error ?? "preview tidak jalan dan tidak ada url eksplisit — panggil builder_preview atau beri url")],
        error: "target web tidak tersedia",
      })
    }
    const effectiveRoute = routeRaw || state.route || "/"
    const sr = parseRes(await setRoute({ route: effectiveRoute }))
    const errors: string[] = []
    if (!sr?.ok) errors.push(`set_route: ${String(sr?.error ?? "route tidak valid")}`)

    let shotPath: string | undefined
    let shotError: string | undefined
    if (input?.screenshot !== false) {
      const sh = parseRes(await screenshot({ url, width: input?.width, height: input?.height }, ctx))
      if (sh?.ok) shotPath = String(sh.file ?? "")
      else shotError = String(sh?.error ?? "screenshot gagal")
    }

    const AUDIT_KEYS = ["layout", "contrast", "accessibility", "performance", "web_security", "secrets", "slop", "slop_rendered", "deps"] as const
    const requested: string[] = []
    if (Array.isArray(input?.audits) && input.audits.length) {
      for (const a of input.audits) {
        const k = str(a).toLowerCase()
        if ((AUDIT_KEYS as readonly string[]).includes(k)) requested.push(k)
        else errors.push(`audit tidak dikenal: ${String(a)}`)
      }
    } else {
      requested.push("layout", "contrast", "accessibility", "performance", "web_security", "secrets", "slop", "slop_rendered")
    }
    const auditFns: Record<string, (i: any, c: any) => Promise<any>> = {
      layout: domAudit("layout"),
      contrast: domAudit("contrast"),
      accessibility: domAudit("accessibility"),
      performance: auditPerformance,
      web_security: auditWebSecurity,
      secrets: auditSecrets,
      slop: auditSlop,
      slop_rendered: domAudit("slop"),
      deps: auditDeps,
    }
    const audits: Record<string, unknown> = {}
    for (const key of requested) {
      const r = parseRes(await auditFns[key]({ route: effectiveRoute, dir: str(input?.dir) || undefined }, ctx))
      audits[key] = r
      if (!r?.ok) errors.push(`${key}: ${String(r?.error ?? "audit gagal")}`)
    }

    const slopGateOpts = parseSlopGateOpts(input)
    const slopIssues = [
      ...normalizeSlopIssues((audits.slop as any)?.issues, "slop"),
      ...normalizeSlopIssues((audits.slop_rendered as any)?.issues, "slop_rendered"),
    ]
    const slopGate = evaluateSlopGate(slopIssues, slopGateOpts)
    if (slopGate.triggered) {
      errors.push(
        `slop_gate: ${slopGate.counts.at_or_above_threshold} temuan slop >= ${slopGate.threshold} — build ditahan; terapkan saran perbaikan hanya setelah persetujuan`,
      )
    }
    if (slopGate.verdict === "passed_with_known_failures") {
      errors.push(
        `slop_gate: passed with ${slopGate.counts.known_failures} known failures — bukan clean pass; saran perbaikan tetap disertakan, eksekusi di tangan pemanggil`,
      )
    }

    let build: any
    if (input?.build === true && !slopGate.triggered) {
      build = parseRes(await buildWeb({}, ctx))
      if (!build?.ok) errors.push(`build: ${String(build?.error ?? "build gagal")}`)
    }

    return jsonResult({
      ok: errors.length === 0,
      state_line: errors.length === 0 ? "● pass — semua audit web lolos" : `△ issues — ${errors.length} gagal (lihat field errors)`,
      url,
      route: effectiveRoute,
      preview: previewInfo ? { ok: previewInfo.ok, url: previewInfo.url, running: previewInfo.running } : { skipped: true },
      ...(shotPath ? { screenshot: shotPath } : {}),
      ...(shotError ? { screenshot_error: shotError } : {}),
      audits,
      ...(slopIssues.length || slopGateOpts.failOnSlop ? { slop_gate: slopGate } : {}),
      ...(build ? { build } : {}),
      errors,
    })
  }

  // APK Studio: build (default) → audit statis → deteksi runtime jujur.
  // Screenshot runtime hanya dilaporkan bila device benar-benar ada;
  // pilot ini berhenti di DETEKSI (tidak mengarang capture).
  const apkStudio = async (input: any, ctx: any) => {
    const parseRes = (res: any): any => {
      try {
        return typeof res?.content === "string" ? JSON.parse(res.content) : res?.output
      } catch {
        return { ok: false, error: "hasil tool internal tidak bisa diparse" }
      }
    }
    const typeRaw = input?.type === undefined ? "debug" : typeof input.type === "string" ? input.type.trim().toLowerCase() : ""
    if (typeRaw !== "debug" && typeRaw !== "release") {
      return jsonResult({ ok: false, type: typeRaw, error: 'type harus "debug" atau "release"' })
    }
    const type = typeRaw as ApkType
    const slopGateOpts = parseSlopGateOpts(input)
    let precomputedSlop: ReturnType<typeof scanApkSlop> | undefined
    if (slopGateOpts.failOnSlop) {
      precomputedSlop = scanApkSlop(root)
      const preGate = evaluateSlopGate(normalizeSlopIssues(precomputedSlop.issues, "apk_source"), slopGateOpts)
      if (preGate.triggered) {
        return jsonResult({
          ok: false,
          type,
          stage: "slop_gate",
          slop: {
            issues: precomputedSlop.issues.slice(0, 20),
            total: precomputedSlop.issues.length,
            ...(precomputedSlop.truncated ? { truncated: true } : {}),
          },
          slop_gate: preGate,
          errors: [
            `slop_gate: ${preGate.counts.at_or_above_threshold} temuan slop >= ${preGate.threshold} — build ditahan; terapkan saran perbaikan hanya setelah persetujuan`,
          ],
        })
      }
    }
    let apkRel: string | undefined
    let build: any
    if (input?.build !== false) {
      build = parseRes(await buildApk({ type }, ctx))
      if (!build?.ok) {
        return jsonResult({ ok: false, type, stage: "build", error: String(build?.error ?? "build APK gagal") })
      }
      apkRel = String(build.apk ?? "")
    } else {
      apkRel = findApk(root, type)
      if (!apkRel) {
        return jsonResult({
          ok: false,
          type,
          stage: "find",
          error: "tidak ada APK ditemukan di folder build — jalankan dengan build:true (default) atau builder_build_apk dulu",
        })
      }
    }
    let apkMb: number | undefined
    try {
      apkMb = Math.round((fs.statSync(path.join(root, apkRel)).size / (1024 * 1024)) * 100) / 100
    } catch {}

    let auditApkRes: any
    let auditSecRes: any
    const auditErrors: string[] = []
    if (input?.audit !== false) {
      auditApkRes = parseRes(await auditApk({ apk_path: apkRel }, ctx))
      if (!auditApkRes?.ok) auditErrors.push(`audit_apk: ${String(auditApkRes?.error ?? "gagal")}`)
      auditSecRes = parseRes(await auditApkSecurity({ apk_path: apkRel }))
      if (!auditSecRes?.ok) auditErrors.push(`audit_apk_security: ${String(auditSecRes?.error ?? "gagal")}`)
    }

    let runtime: Record<string, unknown>
    const adb = findExecutable("adb")
    if (!adb) {
      runtime = { adb: false, devices: 0, note: "adb tidak ada di PATH — runtime tidak diperiksa (bukan dianggap bersih)" }
    } else {
      const dev = await runCommand({ root, program: adb, args: ["devices"], timeoutMs: 8000, signal: ctx?.signal })
      const devices = dev.output.split("\n").filter((l) => /\tdevice$/.test(l.trim())).length
      runtime = {
        adb: true,
        devices,
        note: devices > 0
          ? "device terdeteksi — capture runtime belum ada di pilot ini (deteksi saja)"
          : "tidak ada device/emulator terdeteksi — screenshot runtime dilewati, bukan dikarang",
      }
    }

    const slop = precomputedSlop ?? (input?.audit !== false ? scanApkSlop(root) : undefined)
    const apkSlopIssues = slop ? normalizeSlopIssues(slop.issues, "apk_source") : []
    const apkSlopGate = slop ? evaluateSlopGate(apkSlopIssues, slopGateOpts) : undefined
    return jsonResult({
      ok: auditErrors.length === 0 && apkSlopGate?.verdict !== "passed_with_known_failures",
      type,
      apk: apkRel,
      ...(slop ? { slop: { issues: slop.issues.slice(0, 20), total: slop.issues.length, ...(slop.truncated ? { truncated: true } : {}) } } : {}),
      ...(apkSlopGate && (apkSlopIssues.length || slopGateOpts.failOnSlop) ? { slop_gate: apkSlopGate } : {}),
      ...(apkMb !== undefined ? { apk_mb: apkMb } : {}),
      ...(build ? { build: { ok: true, apk: build.apk } } : {}),
      ...(auditApkRes ? { audit: auditApkRes } : {}),
      ...(auditSecRes ? { audit_security: auditSecRes } : {}),
      runtime,
      ...(auditErrors.length ? { errors: auditErrors } : {}),
    })
  }

  const tuiThemeAudit = async (input: any) => {
    let themesRaw: Record<string, unknown> | undefined
    const readThemesFile = (raw: string): Record<string, unknown> => {
      const resolved = resolveInsideProject(root, raw)
      if (!resolved.ok) throw new Error(`themesFile di luar proyek: ${raw}`)
      const parsed = JSON.parse(fs.readFileSync(resolved.abs, "utf8"))
      if (parsed && typeof parsed === "object" && parsed.themes && typeof parsed.themes === "object") return parsed.themes
      return parsed
    }
    try {
      if (typeof input?.themesFile === "string" && input.themesFile.trim()) {
        themesRaw = readThemesFile(input.themesFile.trim())
      } else if (input?.themes && typeof input.themes === "object" && !Array.isArray(input.themes)) {
        themesRaw = input.themes
      } else if (input?.palette && typeof input.palette === "object" && !Array.isArray(input.palette)) {
        themesRaw = { [typeof input?.name === "string" && input.name.trim() ? input.name.trim() : "default"]: input.palette }
      }
    } catch (err) {
      return jsonResult({ ok: false, themes: [], error: (err as Error).message })
    }
    if (!themesRaw || !Object.keys(themesRaw).length) {
      return jsonResult({ ok: false, themes: [], error: "beri themes (objek nama→palet), palette tunggal, atau themesFile di dalam proyek" })
    }
    if (Object.keys(themesRaw).length > 50) {
      return jsonResult({ ok: false, themes: [], error: "maks. 50 tema per panggilan" })
    }
    const results: unknown[] = []
    for (const [name, paletteRaw] of Object.entries(themesRaw)) {
      if (!paletteRaw || typeof paletteRaw !== "object" || Array.isArray(paletteRaw)) {
        return jsonResult({ ok: false, themes: [], error: `tema ${name}: palet harus objek role→warna` })
      }
      const palette: Record<string, string | string[] | undefined> = {}
      for (const [role, v] of Object.entries(paletteRaw as Record<string, unknown>)) {
        if (typeof v === "string") palette[role] = v
        else if (Array.isArray(v) && v.every((x) => typeof x === "string")) palette[role] = v as string[]
        else if (v !== undefined) return jsonResult({ ok: false, themes: [], error: `tema ${name}: warna ${role} harus string hex atau array hex` })
      }
      try {
        results.push(
          auditTuiTheme(name, palette, {
            defaultBackground: typeof input?.defaultBackground === "string" ? input.defaultBackground : undefined,
          }),
        )
      } catch (err) {
        return jsonResult({ ok: false, themes: [], error: `tema ${name}: ${(err as Error).message}` })
      }
    }
    return jsonResult({ ok: true, thresholds: { pass: 4.5, warn: 3.0 }, themes: results })
  }

  const validateBenchInput = (
    input: any,
  ): { pattern: string; pkg: string; count: number; timeoutMs: number } | { error: string } => {
    const pattern = typeof input?.pattern === "string" && input.pattern.trim() ? input.pattern.trim() : "."
    const pkg = typeof input?.pkg === "string" && input.pkg.trim() ? input.pkg.trim() : "./..."
    // pkg harus pola paket Go murni — nilai berawalan "-" ditolak
    // supaya tidak bisa menyusup sebagai flag go test tambahan (mis. -exec).
    const pkgValid =
      (/^\.{1,2}\/[A-Za-z0-9_.\/-]*$/.test(pkg) || /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/.test(pkg)) &&
      !pkg.split("/").includes("..")
    if (pattern.length > 200 || /\s/.test(pattern) || pattern.startsWith("-") || !pkgValid) {
      return {
        error:
          "pattern/pkg tidak valid (pattern maks. 200 karakter tanpa spasi dan tidak diawali '-'; pkg harus pola paket Go seperti ./... atau ./cmd/app)",
      }
    }
    // Minimal 5 sampel: ns/op Termux sangat berisik antar-run.
    const count = Math.max(5, clampInt(input?.count, 5, 1, 10) ?? 5)
    const timeoutMs = clampInt(input?.timeoutMs, 180000, 10000, 600000) ?? 180000
    return { pattern, pkg, count, timeoutMs }
  }

  const runBenchmarks = async (
    cwd: string,
    opts: { pattern: string; pkg: string; count: number; timeoutMs: number; signal?: AbortSignal; profile?: boolean },
  ): Promise<
    | { ok: true; rows: ReturnType<typeof aggregateBenchmarks>; cpuTop?: string[]; memTop?: string[]; profileErrors?: string[] }
    | { ok: false; error: string }
  > => {
    const r = await runCommand({
      root: cwd,
      program: "go",
      args: ["test", "-run", "^$", "-bench", opts.pattern, "-benchmem", `-count=${opts.count}`, opts.pkg],
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      maxOutputChars: 1000000,
    })
    if (r.spawnError) return { ok: false, error: `go tidak bisa dijalankan: ${r.spawnError}` }
    const rows = aggregateBenchmarks(parseBenchmarkOutput(r.output))
    if (r.code !== 0 || rows.length === 0) {
      const tail = r.output.trim().split("\n").filter(Boolean).slice(-3).join(" | ").slice(0, 300)
      return { ok: false, error: `go test -bench keluar dengan exit ${r.code}${tail ? ` — ${tail}` : ""}` }
    }
    const out: { ok: true; rows: ReturnType<typeof aggregateBenchmarks>; cpuTop?: string[]; memTop?: string[]; profileErrors?: string[] } = { ok: true, rows }
    if (opts.profile) {
      const profDir = fs.mkdtempSync(path.join(os.tmpdir(), "builder-pprof-"))
      try {
        const cpuPath = path.join(profDir, "cpu.prof")
        const memPath = path.join(profDir, "mem.prof")
        const pr = await runCommand({
          root: cwd,
          program: "go",
          args: [
            "test", "-run", "^$", "-bench", opts.pattern, "-benchmem", `-count=1`,
            `-cpuprofile=${cpuPath}`, `-memprofile=${memPath}`, opts.pkg,
          ],
          timeoutMs: opts.timeoutMs,
          signal: opts.signal,
          maxOutputChars: 200000,
        })
        const topLines = async (prof: string): Promise<string[]> => {
          const t = await runCommand({
            root: cwd,
            program: "go",
            args: ["tool", "pprof", "-top", "-nodecount=15", prof],
            timeoutMs: 60000,
            signal: opts.signal,
            maxOutputChars: 200000,
          })
          if (t.spawnError || t.code !== 0) return []
          // Format baris -top: kolom pertama DURASI ("1.17s 96.69% ..."),
          // bukan persen — regex lama yang menuntut % langsung setelah
          // angka tidak pernah cocok dan selalu menghasilkan [].
          return t.output
            .split("\n")
            .filter((l) => /^\s*(?:[\d.]+[A-Za-zµ]*\s+)?[\d.]+%/.test(l) && !l.trim().startsWith("flat"))
            .slice(0, 15)
            .map((l) => l.trim().slice(0, 160))
        }
        const profileErrors: string[] = []
        if (pr.code === 0 && !pr.spawnError) {
          out.cpuTop = await topLines(cpuPath)
          out.memTop = await topLines(memPath)
          if (!out.cpuTop.length) profileErrors.push("profil cpu kosong/tidak terbaca (sampel profiling mungkin terlalu singkat)")
          if (!out.memTop.length) profileErrors.push("profil memori kosong/tidak terbaca")
        } else {
          const tail = pr.output.trim().split("\n").filter(Boolean).slice(-2).join(" | ").slice(0, 250)
          profileErrors.push(`run profil gagal${pr.spawnError ? ` (${pr.spawnError})` : ` (exit ${pr.code})`}${tail ? ` — ${tail}` : ""}`)
        }
        if (profileErrors.length) out.profileErrors = profileErrors
      } finally {
        try {
          fs.rmSync(profDir, { recursive: true, force: true })
        } catch {}
      }
    }
    return out
  }

  const benchTool = async (input: any, ctx: any) => {
    const valid = validateBenchInput(input)
    if ("error" in valid) return jsonResult({ ok: false, rows: [], error: valid.error })
    const { count } = valid
    const ran = await runBenchmarks(root, { ...valid, signal: ctx?.signal })
    if (!ran.ok) return jsonResult({ ok: false, rows: [], error: ran.error })
    const rows = ran.rows
    return jsonResult({
      ok: rows.length > 0,
      rows,
      summary: {
        benchmarks: rows.length,
        samples_per_benchmark: count,
        fastest: rows[0] ?? null,
        slowest: rows[rows.length - 1] ?? null,
        least_allocations: rows.reduce<typeof rows[0] | null>(
          (best, row) => (row.allocs_per_op !== undefined && (!best || row.allocs_per_op < (best.allocs_per_op ?? Infinity)) ? row : best),
          null,
        ),
        noisy_benchmarks: rows.filter((r) => r.noisy).map((r) => r.benchmark),
        primary_metric: "allocs_per_op (deterministic) — gate before/after claims on allocations; treat median ns/op with its cv/noisy flag",
      },
      state_line: tuiStateLine({ ok: true, screen: `${rows.length} benchmark result(s)` }),
    })
  }

  const benchCompareTool = async (input: any, ctx: any) => {
    const valid = validateBenchInput(input)
    if ("error" in valid) return jsonResult({ ok: false, comparisons: [], error: valid.error })
    const strIn = (v: unknown): string => (typeof v === "string" ? v.trim() : "")
    const baseRef = strIn(input?.baseRef) || "HEAD~1"
    const headRef = strIn(input?.headRef) || "HEAD"
    if (baseRef.startsWith("-") || headRef.startsWith("-") || baseRef.length > 200 || headRef.length > 200) {
      return jsonResult({ ok: false, comparisons: [], error: "baseRef/headRef tidak valid" })
    }
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "builder-bench-base-"))
    const tmpHead = fs.mkdtempSync(path.join(os.tmpdir(), "builder-bench-head-"))
    const worktrees: string[] = []
    const cleanupWorktrees = async () => {
      for (const dir of worktrees) {
        await runCommand({ root, program: "git", args: ["worktree", "remove", "--force", dir], timeoutMs: 60000, signal: ctx?.signal }).catch(() => {})
      }
      for (const dir of [tmpBase, tmpHead]) {
        try {
          fs.rmSync(dir, { recursive: true, force: true })
        } catch {}
      }
    }
    try {
      for (const [dir, ref] of [
        [tmpBase, baseRef],
        [tmpHead, headRef],
      ] as const) {
        const add = await runCommand({
          root,
          program: "git",
          args: ["worktree", "add", "--detach", dir, ref],
          timeoutMs: 120000,
          signal: ctx?.signal,
          maxOutputChars: 200000,
        })
        if (add.spawnError || add.code !== 0) {
          const tail = add.output.trim().split("\n").filter(Boolean).slice(-2).join(" | ").slice(0, 300)
          return jsonResult({ ok: false, comparisons: [], error: `git worktree add ${ref} gagal${add.spawnError ? ` (${add.spawnError})` : ` (exit ${add.code})`}${tail ? ` — ${tail}` : ""}` })
        }
        worktrees.push(dir)
      }
      const base = await runBenchmarks(tmpBase, { ...valid, signal: ctx?.signal })
      if (!base.ok) return jsonResult({ ok: false, comparisons: [], error: `bench base (${baseRef}): ${base.error}` })
      const head = await runBenchmarks(tmpHead, {
        ...valid,
        signal: ctx?.signal,
        profile: input?.pprof !== false,
      })
      if (!head.ok) return jsonResult({ ok: false, comparisons: [], error: `bench head (${headRef}): ${head.error}` })

      const baseByName = new Map(base.rows.map((r) => [r.benchmark, r]))
      const headByName = new Map(head.rows.map((r) => [r.benchmark, r]))
      const names = [...new Set([...baseByName.keys(), ...headByName.keys()])].sort()
      const pctDelta = (before: number, after: number): number => (before === 0 ? 0 : Math.round(((after - before) / before) * 1000) / 10)
      const comparisons = names.map((name) => {
        const b = baseByName.get(name)
        const h = headByName.get(name)
        if (!b || !h) {
          return {
            benchmark: name,
            present_in_base: Boolean(b),
            present_in_head: Boolean(h),
          }
        }
        return {
          benchmark: name,
          median_ns_per_op_before: b.median_ns_per_op,
          median_ns_per_op_after: h.median_ns_per_op,
          median_ns_delta_pct: pctDelta(b.median_ns_per_op, h.median_ns_per_op),
          cv_before: b.cv,
          cv_after: h.cv,
          noisy: b.noisy || h.noisy,
          bytes_per_op_before: b.bytes_per_op ?? null,
          bytes_per_op_after: h.bytes_per_op ?? null,
          allocs_per_op_before: b.allocs_per_op ?? null,
          allocs_per_op_after: h.allocs_per_op ?? null,
          allocs_delta: b.allocs_per_op !== undefined && h.allocs_per_op !== undefined ? h.allocs_per_op - b.allocs_per_op : null,
          allocs_regression: b.allocs_per_op !== undefined && h.allocs_per_op !== undefined && h.allocs_per_op > b.allocs_per_op,
        }
      })
      const regressions = comparisons
        .filter((c) => "allocs_regression" in c && c.allocs_regression)
        .map((c) => c.benchmark)
      const pprofErrors = head.profileErrors ?? []
      return jsonResult({
        // Profil yang diminta tapi kosong/gagal adalah error eksplisit,
        // bukan ok:true dengan data kosong diam-diam.
        ok: regressions.length === 0 && pprofErrors.length === 0,
        base_ref: baseRef,
        head_ref: headRef,
        samples_per_benchmark: valid.count,
        comparisons,
        regressions_allocs: regressions,
        ...(head.cpuTop ? { pprof_cpu_top: head.cpuTop } : {}),
        ...(head.memTop ? { pprof_mem_top: head.memTop } : {}),
        ...(pprofErrors.length ? { pprof_errors: pprofErrors } : {}),
        gate: "regression = median allocs/op naik (deterministik); ns/op hanya informatif dengan cv/noisy",
        state_line: tuiStateLine({ ok: true, screen: `${comparisons.length} benchmark comparison(s)` }),
      })
    } finally {
      await cleanupWorktrees()
    }
  }

  const benchCmdTool = async (input: any, ctx: any) => {
    const argvOf = (v: unknown): string[] | undefined =>
      Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === "string" && s.length > 0) ? (v as string[]) : undefined
    const command = argvOf(input?.command)
    if (!command) return jsonResult({ ok: false, error: "command wajib berupa array argv non-kosong, mis. [\"node\", \"script.js\"]" })
    const compare = input?.compare !== undefined ? argvOf(input.compare) : undefined
    if (input?.compare !== undefined && !compare) {
      return jsonResult({ ok: false, error: "compare harus berupa array argv non-kosong" })
    }
    const prepare = input?.prepare !== undefined ? argvOf(input.prepare) : undefined
    if (input?.prepare !== undefined && !prepare) {
      return jsonResult({ ok: false, error: "prepare harus berupa array argv non-kosong" })
    }
    const runs = clampInt(input?.runs, 7, 3, 30) ?? 7
    const warmup = clampInt(input?.warmup, 1, 0, 5) ?? 1
    const timeoutMs = clampInt(input?.timeoutMs, 60000, 1000, 300000) ?? 60000
    const runOpts = { root, runs, warmup, prepare, timeoutMs, signal: ctx?.signal }
    const mainRun = await timeCommandRuns({ ...runOpts, argv: command })
    if ("error" in mainRun) return jsonResult({ ok: false, error: mainRun.error })
    const main = { command: command.join(" ").slice(0, 200), ...summarizeTimes(mainRun.times) }
    const output: Record<string, unknown> = { ok: true, runs, warmup, main }
    if (compare) {
      const cmpRun = await timeCommandRuns({ ...runOpts, argv: compare })
      if ("error" in cmpRun) return jsonResult({ ok: false, error: cmpRun.error, main })
      const cmp = summarizeTimes(cmpRun.times)
      output.compare = {
        command: compare.join(" ").slice(0, 200),
        ...cmp,
        vs_main_percent: main.median_ms > 0 ? Math.round(((cmp.median_ms - main.median_ms) / main.median_ms) * 1000) / 10 : null,
      }
    }
    return jsonResult(output)
  }

  const testCmdTool = async (input: any, ctx: any) => {
    const argvOf = (v: unknown): string[] | undefined =>
      Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === "string" && s.length > 0) ? (v as string[]) : undefined
    const kindRaw = typeof input?.kind === "string" ? input.kind.trim().toLowerCase() : ""
    const kind: TestKind = kindRaw === "typecheck" ? "typecheck" : "test"
    let argv = argvOf(input?.command)
    if (input?.command !== undefined && !argv) {
      return jsonResult({ ok: false, kind, command: "", code: null, duration_ms: 0, timed_out: false, aborted: false, failures: [], failures_truncated: false, passed: null, failed: null, skipped: null, total: null, error: "command harus berupa array argv non-kosong, mis. [\"go\", \"test\", \"./...\"]" })
    }
    if (!argv) {
      const detected = detectTestCommand(root, kind)
      if ("error" in detected) {
        return jsonResult({ ok: false, kind, command: "", code: null, duration_ms: 0, timed_out: false, aborted: false, failures: [], failures_truncated: false, passed: null, failed: null, skipped: null, total: null, error: detected.error })
      }
      argv = detected.argv
    }
    const timeoutMs = clampInt(input?.timeoutMs, 300000, 1000, 600000) ?? 300000
    const maxFailures = clampInt(input?.maxFailures, 20, 1, 100) ?? 20
    const report = await runTestCommand({ root, argv, kind, timeoutMs, signal: ctx?.signal, maxFailures })
    return jsonResult({ ...report })
  }

  const backtestSweepTool = async (input: any, ctx: any) => {
    const strIn = (v: unknown): string => (typeof v === "string" ? v.trim() : "")
    const symbolsRaw = Array.isArray(input?.symbols) ? input.symbols : []
    const symbols = symbolsRaw.filter((s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9./-]+$/.test(s.trim()))
    if (!symbols.length || symbols.length > 20 || symbolsRaw.length !== symbols.length) {
      return jsonResult({ ok: false, rows: [], error: "symbols wajib berupa 1-20 string pasangan valid (mis. BNB/IDR)" })
    }
    const gridRaw = (input?.grid ?? {}) as Record<string, unknown>
    if (!gridRaw || typeof gridRaw !== "object" || Array.isArray(gridRaw)) {
      return jsonResult({ ok: false, rows: [], error: "grid harus objek {path.config: [nilai,...]}" })
    }
    const gridEntries: { path: string[]; values: (string | number | boolean)[] }[] = []
    for (const [pathKey, values] of Object.entries(gridRaw)) {
      const segments = pathKey.split(".")
      if (!segments.every((s) => /^[A-Za-z0-9_]+$/.test(s)) || segments.length > 6) {
        return jsonResult({ ok: false, rows: [], error: `path grid tidak valid: ${pathKey}` })
      }
      if (!Array.isArray(values) || !values.length || values.length > 5 || !values.every((v) => ["string", "number", "boolean"].includes(typeof v))) {
        return jsonResult({ ok: false, rows: [], error: `nilai grid ${pathKey} harus array 1-5 skalar` })
      }
      gridEntries.push({ path: segments, values: values as (string | number | boolean)[] })
    }
    if (gridEntries.length > 6) return jsonResult({ ok: false, rows: [], error: "grid maks. 6 dimensi" })
    type FeeScenario = { name: string; buyFeeRate: number; sellFeeRate: number }
    let feeScenarios: FeeScenario[] = [{ name: "base", buyFeeRate: 0, sellFeeRate: 0 }]
    if (input?.feeScenarios !== undefined) {
      if (!Array.isArray(input.feeScenarios) || !input.feeScenarios.length || input.feeScenarios.length > 4) {
        return jsonResult({ ok: false, rows: [], error: "feeScenarios harus array 1-4 entri {name, buyFeeRate, sellFeeRate}" })
      }
      feeScenarios = []
      for (const f of input.feeScenarios as Record<string, unknown>[]) {
        const name = strIn(f?.name)
        const buy = typeof f?.buyFeeRate === "number" && Number.isFinite(f.buyFeeRate) ? f.buyFeeRate : NaN
        const sell = typeof f?.sellFeeRate === "number" && Number.isFinite(f.sellFeeRate) ? f.sellFeeRate : NaN
        if (!name || !(buy >= 0 && buy <= 0.1) || !(sell >= 0 && sell <= 0.1)) {
          return jsonResult({ ok: false, rows: [], error: "feeScenarios: name wajib, buy/sellFeeRate 0..0.1" })
        }
        feeScenarios.push({ name, buyFeeRate: buy, sellFeeRate: sell })
      }
    }
    // Kombinasi grid (kartesian), dibatasi total baris akhir.
    let combos: Record<string, string | number | boolean>[] = [{}]
    for (const entry of gridEntries) {
      const next: Record<string, string | number | boolean>[] = []
      for (const combo of combos) {
        for (const v of entry.values) next.push({ ...combo, [entry.path.join(".")]: v })
      }
      combos = next
    }
    const totalRowsEstimate = combos.length * symbols.length * feeScenarios.length
    if (combos.length > 64 || totalRowsEstimate > 256) {
      return jsonResult({ ok: false, rows: [], error: `sweep terlalu besar: ${combos.length} kombinasi x ${symbols.length} simbol x ${feeScenarios.length} fee = ${totalRowsEstimate} baris (maks. 256)` })
    }
    const configRel = strIn(input?.configPath) || "config.json"
    const resolvedConfig = resolveInsideProject(root, configRel)
    if (!resolvedConfig.ok) return jsonResult({ ok: false, rows: [], error: `configPath tidak valid: ${configRel}` })
    let baseConfig: Record<string, unknown>
    try {
      baseConfig = JSON.parse(fs.readFileSync(resolvedConfig.abs, "utf8")) as Record<string, unknown>
    } catch (err) {
      return jsonResult({ ok: false, rows: [], error: `config tidak bisa dibaca: ${(err as Error).message}` })
    }
    const sweepDir = fs.mkdtempSync(path.join(os.tmpdir(), "builder-sweep-"))
    const rows: Record<string, unknown>[] = []
    const errors: string[] = []
    const medianNums = (vals: number[]): number => {
      if (!vals.length) return 0
      const sorted = [...vals].sort((a, b) => a - b)
      const mid = Math.floor(sorted.length / 2)
      return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
    }
    const statsOf = (rets: number[]): { trades: number; winrate_pct: number; median_return_pct: number; avg_return_pct: number } => ({
      trades: rets.length,
      winrate_pct: rets.length ? Math.round((rets.filter((x) => x > 0).length / rets.length) * 1000) / 10 : 0,
      median_return_pct: Math.round(medianNums(rets) * 100) / 100,
      avg_return_pct: rets.length ? Math.round((rets.reduce((a, b) => a + b, 0) / rets.length) * 100) / 100 : 0,
    })
    try {
      const explicitBinary = strIn(input?.binary)
      let binaryArgv: string[]
      if (explicitBinary) {
        const resolvedBin = resolveInsideProject(root, explicitBinary)
        if (!resolvedBin.ok) return jsonResult({ ok: false, rows: [], error: `binary di luar proyek: ${explicitBinary}` })
        binaryArgv = [resolvedBin.abs]
      } else {
        const packaged = findPackageBinary()
        if (packaged) {
          binaryArgv = [packaged]
        } else if (fs.existsSync(path.join(root, "go.mod"))) {
          const built = await buildGoBinaryInto(sweepDir, ctx?.signal)
          if (!built.ok) return jsonResult({ ok: false, rows: [], error: built.error })
          binaryArgv = [built.bin]
        } else {
          return jsonResult({ ok: false, rows: [], error: "tidak ada biner dist/ dan bukan proyek Go untuk build sekali — beri input binary" })
        }
      }
      const timeoutMs = clampInt(input?.timeoutMs, 120000, 10000, 600000) ?? 120000
      const splitHalf = input?.splitHalf !== false
      for (const combo of combos) {
        const cfgCopy = JSON.parse(JSON.stringify(baseConfig)) as Record<string, unknown>
        for (const [dotted, value] of Object.entries(combo)) {
          const segments = dotted.split(".")
          let node: Record<string, unknown> = cfgCopy
          for (let i = 0; i < segments.length - 1; i++) {
            const cur = node[segments[i]]
            if (!cur || typeof cur !== "object" || Array.isArray(cur)) node[segments[i]] = {}
            node = node[segments[i]] as Record<string, unknown>
          }
          node[segments[segments.length - 1]] = value
        }
        const tmpConfig = path.join(sweepDir, "config.json")
        fs.writeFileSync(tmpConfig, JSON.stringify(cfgCopy, null, 2) + "\n", "utf8")
        for (const symbol of symbols) {
          const r = await runCommand({
            root,
            program: binaryArgv[0],
            args: [...binaryArgv.slice(1), "--config", tmpConfig, "--backtest", symbol, "--json"],
            timeoutMs,
            signal: ctx?.signal,
            maxOutputChars: 4000000,
          })
          if (r.spawnError || r.code !== 0) {
            const tail = r.output.trim().split("\n").filter(Boolean).slice(-2).join(" | ").slice(0, 250)
            errors.push(`${symbol} ${JSON.stringify(combo)}: gagal${r.spawnError ? ` (${r.spawnError})` : ` (exit ${r.code})`}${tail ? ` — ${tail}` : ""}`)
            continue
          }
          let result: any
          try {
            const start = r.output.indexOf("{")
            const end = r.output.lastIndexOf("}")
            result = JSON.parse(r.output.slice(start, end + 1))
          } catch {
            errors.push(`${symbol} ${JSON.stringify(combo)}: output bukan JSON result yang bisa diparse`)
            continue
          }
          const trades: any[] = Array.isArray(result.trades) ? result.trades : []
          const summary: any = result.summary ?? {}
          const grossRets = trades.map((t) => (typeof t.return_pct === "number" ? t.return_pct : 0))
          let halves: { half1: ReturnType<typeof statsOf>; half2: ReturnType<typeof statsOf>; overfit_risk: boolean } | undefined
          if (splitHalf && typeof result.from === "string" && typeof result.to === "string") {
            const fromMs = Date.parse(result.from)
            const toMs = Date.parse(result.to)
            if (Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs > fromMs) {
              const mid = new Date(fromMs + (toMs - fromMs) / 2).toISOString().slice(0, 10)
              const h1 = trades.filter((t) => String(t.entry_date ?? "") < mid).map((t) => (typeof t.return_pct === "number" ? t.return_pct : 0))
              const h2 = trades.filter((t) => String(t.entry_date ?? "") >= mid).map((t) => (typeof t.return_pct === "number" ? t.return_pct : 0))
              const s1 = statsOf(h1)
              const s2 = statsOf(h2)
              const signFlip =
                (s1.median_return_pct > 0 && s2.median_return_pct < 0) || (s1.median_return_pct < 0 && s2.median_return_pct > 0)
              halves = {
                half1: s1,
                half2: s2,
                overfit_risk: grossRets.length >= 6 && (signFlip || s1.trades < 3 || s2.trades < 3),
              }
            }
          }
          for (const fee of feeScenarios) {
            const isZeroFee = fee.buyFeeRate === 0 && fee.sellFeeRate === 0
            const netRets = grossRets.map((g) => ((1 + g / 100) * (1 - fee.buyFeeRate) * (1 - fee.sellFeeRate) - 1) * 100)
            const stats = isZeroFee
              ? {
                  trades: typeof summary.trades === "number" ? summary.trades : grossRets.length,
                  winrate_pct: typeof summary.win_rate_pct === "number" ? summary.win_rate_pct : statsOf(grossRets).winrate_pct,
                  median_return_pct: typeof summary.median_return_pct === "number" ? summary.median_return_pct : statsOf(grossRets).median_return_pct,
                  avg_return_pct: typeof summary.avg_return_pct === "number" ? summary.avg_return_pct : statsOf(grossRets).avg_return_pct,
                }
              : statsOf(netRets)
            rows.push({
              symbol,
              params: combo,
              fee_scenario: fee.name,
              trades: stats.trades,
              small_sample: stats.trades < 30,
              winrate_pct: stats.winrate_pct,
              median_return_pct: stats.median_return_pct,
              avg_return_pct: stats.avg_return_pct,
              tp1_hit_rate_pct: typeof summary.tp1_hit_rate_pct === "number" ? summary.tp1_hit_rate_pct : null,
              invalidations: typeof summary.invalidations === "number" ? summary.invalidations : null,
              ...(halves ? { half1: halves.half1, half2: halves.half2, overfit_risk: halves.overfit_risk } : {}),
            })
          }
        }
      }
    } finally {
      try {
        fs.rmSync(sweepDir, { recursive: true, force: true })
      } catch {}
    }
    let outFileAbs: string | undefined
    if (typeof input?.outFile === "string" && input.outFile.trim()) {
      const resolvedOut = resolveInsideProject(root, input.outFile.trim())
      if (!resolvedOut.ok) return jsonResult({ ok: false, rows, error: `outFile di luar proyek: ${input.outFile}` })
      outFileAbs = resolvedOut.abs
      fs.mkdirSync(path.dirname(outFileAbs), { recursive: true })
      if (outFileAbs.toLowerCase().endsWith(".csv")) {
        const esc = (v: unknown): string => `"${String(v ?? "").replace(/"/g, '""')}"`
        const header = ["symbol", "fee_scenario", "params", "trades", "winrate_pct", "median_return_pct", "avg_return_pct", "tp1_hit_rate_pct", "invalidations", "half1_median", "half2_median", "overfit_risk"]
        const body = rows.map((r) =>
          [
            r.symbol,
            r.fee_scenario,
            JSON.stringify(r.params),
            r.trades,
            r.winrate_pct,
            r.median_return_pct,
            r.avg_return_pct,
            r.tp1_hit_rate_pct ?? "",
            r.invalidations ?? "",
            (r.half1 as { median_return_pct?: number } | undefined)?.median_return_pct ?? "",
            (r.half2 as { median_return_pct?: number } | undefined)?.median_return_pct ?? "",
            r.overfit_risk ?? "",
          ]
            .map(esc)
            .join(","),
        )
        fs.writeFileSync(outFileAbs, [header.join(","), ...body].join("\n") + "\n", "utf8")
      } else {
        fs.writeFileSync(outFileAbs, JSON.stringify({ rows, errors }, null, 2) + "\n", "utf8")
      }
    }
    const apkStateLine = errors.length === 0 && rows.length > 0 ? "● pass — APK build lolos" : `△ issues — ${errors.length} gagal (lihat field errors)`;
    return jsonResult({
      ok: errors.length === 0 && rows.length > 0,
      state_line: apkStateLine,
      rows,
      errors,
      ...(outFileAbs ? { out_file: outFileAbs } : {}),
      ...(errors.length ? { error: `${errors.length} run gagal (lihat errors[])` } : {}),
    })
  }

  const worktreeTool = async (input: any, ctx: any) => {
    const strIn = (v: unknown): string => (typeof v === "string" ? v.trim() : "")
    const action = strIn(input?.action)
    const gitRun = (cwd: string, args: string[]) =>
      runCommand({ root: cwd, program: "git", args, timeoutMs: 120000, signal: ctx?.signal, maxOutputChars: 200000 })
    const topRun = await gitRun(root, ["rev-parse", "--show-toplevel"])
    const mainRoot = topRun.output.trim()
    if (topRun.spawnError || topRun.code !== 0 || !mainRoot) {
      return jsonResult({ ok: false, error: "root sesi bukan git repository — worktree butuh repo git" })
    }
    const parseList = (out: string): { path: string; head?: string; branch?: string; detached?: boolean }[] => {
      const entries: { path: string; head?: string; branch?: string; detached?: boolean }[] = []
      let cur: { path: string; head?: string; branch?: string; detached?: boolean } | undefined
      for (const line of out.split("\n")) {
        if (line.startsWith("worktree ")) {
          cur = { path: line.slice("worktree ".length).trim() }
          entries.push(cur)
        } else if (cur && line.startsWith("HEAD ")) cur.head = line.slice(5).trim()
        else if (cur && line.startsWith("branch ")) cur.branch = line.slice(7).trim()
        else if (cur && line === "detached") cur.detached = true
      }
      return entries
    }
    if (action === "list") {
      const r = await gitRun(mainRoot, ["worktree", "list", "--porcelain"])
      if (r.spawnError || r.code !== 0) return jsonResult({ ok: false, error: `git worktree list gagal${r.spawnError ? ` (${r.spawnError})` : ""}` })
      const worktrees = parseList(r.output)
      return jsonResult({
        ok: true,
        main: mainRoot,
        worktrees,
        state_line: tuiStateLine({ ok: true, screen: `${worktrees.length} worktree terdaftar` }),
      })
    }
    const name = strIn(input?.name)
    if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(name)) {
      return jsonResult({ ok: false, error: "name wajib slug [a-z0-9][a-z0-9_-]{0,40} (mis. fix-sesi-1)" })
    }
    const target = path.join(path.dirname(mainRoot), `${path.basename(mainRoot)}-${name}`)
    if (action === "create") {
      const ref = strIn(input?.ref) || "HEAD"
      if (ref.startsWith("-") || /\s/.test(ref) || ref.length > 200) {
        return jsonResult({ ok: false, error: "ref tidak valid" })
      }
      if (fs.existsSync(target)) return jsonResult({ ok: false, error: `path sudah ada: ${target}` })
      const r = await gitRun(mainRoot, ["worktree", "add", "--detach", target, ref])
      if (r.spawnError || r.code !== 0) {
        const tail = r.output.trim().split("\n").filter(Boolean).slice(-2).join(" | ").slice(0, 250)
        return jsonResult({ ok: false, error: `git worktree add gagal${r.spawnError ? ` (${r.spawnError})` : ` (exit ${r.code})`}${tail ? ` — ${tail}` : ""}` })
      }
      return jsonResult({
        ok: true,
        action: "create",
        name,
        path: target,
        ref,
        main: mainRoot,
        state_line: tuiStateLine({ ok: true, screen: "worktree created" }),
      })
    }
    if (action === "remove") {
      const listRun = await gitRun(mainRoot, ["worktree", "list", "--porcelain"])
      const registered = parseList(listRun.output).map((w) => w.path)
      if (!registered.includes(target) && !registered.includes(path.resolve(target))) {
        return jsonResult({ ok: false, error: `worktree tidak terdaftar: ${target} (pakai action list untuk melihat yang terdaftar)` })
      }
      const args = ["worktree", "remove", ...(input?.force === true ? ["--force"] : []), target]
      const r = await gitRun(mainRoot, args)
      if (r.spawnError || r.code !== 0) {
        const tail = r.output.trim().split("\n").filter(Boolean).slice(-2).join(" | ").slice(0, 250)
        return jsonResult({
          ok: false,
          error: `git worktree remove gagal${r.spawnError ? ` (${r.spawnError})` : ` (exit ${r.code})`}${tail ? ` — ${tail}` : ""} — bila worktree kotor, ulangi dengan force:true`,
        })
      }
      return jsonResult({
        ok: true,
        action: "remove",
        name,
        path: target,
        main: mainRoot,
        state_line: tuiStateLine({ ok: true, screen: "worktree removed" }),
      })
    }
    return jsonResult({ ok: false, error: 'action harus "create", "list", atau "remove"' })
  }

  // Tanam AGENTS.md pemetaan tugas→tool per proyek: deteksi stack dari
  // marker file, tulis aturan lokal-mesin, dan pastikan /AGENTS.md masuk
  // .gitignore proyek itu. Menolak menimpa AGENTS.md yang ada tanpa force.
  const agentsScaffoldTool = async (input: any) => {
    const resolved = resolveProjectDir(root, typeof input?.path === "string" ? input.path : "")
    if (!resolved.ok) return jsonResult({ ok: false, path: "", error: resolved.error })
    const dirAbs = resolved.abs
    let stat: fs.Stats
    try {
      stat = fs.statSync(dirAbs)
    } catch {
      return jsonResult({ ok: false, path: "", error: `direktori tidak ditemukan: ${resolved.rel || "."}` })
    }
    if (!stat.isDirectory()) return jsonResult({ ok: false, path: "", error: `bukan direktori: ${resolved.rel}` })
    const agentsAbs = path.join(dirAbs, "AGENTS.md")
    const agentsRel = resolved.rel ? `${resolved.rel}/AGENTS.md` : "AGENTS.md"
    if (fs.existsSync(agentsAbs) && input?.force !== true) {
      return jsonResult({ ok: false, path: agentsRel, error: `AGENTS.md sudah ada: ${agentsRel} — pakai force:true untuk menimpa` })
    }
    const has = (name: string) => fs.existsSync(path.join(dirAbs, name))
    const stacks: string[] = []
    const stackLines: string[] = []
    if (has("go.mod")) {
      stacks.push("Go")
      stackLines.push("- **Test terarah Go** (`go test ./paket -run …`) dan **go vet** → `builder_test_cmd`; **suite penuh** (`go test ./...`) hanya via CI (`deployer_ci_status`/`deployer_ci_wait`), lokal hanya untuk angka docs detached ke log.")
      stackLines.push("- **Benchmark Go** → `builder_bench`/`builder_bench_cmd`, bukan `go test -bench` mentah berulang.")
    }
    if (has("Cargo.toml")) {
      stacks.push("Rust")
      stackLines.push("- **Test terarah Rust** (`cargo test <nama>`) dan **clippy** → `builder_test_cmd` (argv eksplisit); **suite penuh** (`cargo test --workspace`) hanya via CI, lokal hanya untuk angka docs detached ke log.")
    }
    if (has("package.json")) {
      const ts = has("tsconfig.json") ? "TypeScript" : "Node"
      stacks.push(ts)
      stackLines.push(`- **Test/typecheck ${ts}** → ` + "`builder_test_cmd`" + ` (kind typecheck untuk tsc); **suite penuh** hanya via CI, lokal hanya untuk angka docs detached ke log.`)
    }
    if (has("pyproject.toml") || has("requirements.txt")) {
      stacks.push("Python")
      stackLines.push("- **Test Python terarah** (`pytest <path> -k …`) → `builder_test_cmd`; suite penuh hanya via CI.")
    }
    if (has("v.mod")) {
      stacks.push("V")
      stackLines.push("- **Test terarah V** (`v test <path>`) dan **vet** → `builder_test_cmd` (auto-detect `v.mod`); **suite penuh** hanya via CI, lokal hanya untuk angka docs detached ke log.")
    }
    const content = [
      "# Aturan Proyek (lokal-mesin, di-ignore git)",
      "",
      "Aturan global (`~/.config/opencode/AGENTS.md`) dan workspace induk tetap",
      "berlaku penuh; file ini memuat pemetaan tugas → tool khusus proyek ini",
      `(stack terdeteksi: ${stacks.length ? stacks.join(", ") : "umum — sesuaikan manual"}).`,
      "",
      "## Pemetaan tugas → tool (wajib)",
      "",
      "- **Baca/explore** → tool `read`, `grep`, `glob`. Dilarang `cat`/`head`/`tail`/`sed -n`/skrip python pembaca file di shell.",
      "- **Ubah file** → tool `edit`/`write`. Dilarang `sed -i`/redirect penimpa shell.",
      ...stackLines,
      "- **Review/audit** → tools `reviewer_*` via execute.",
      "- **Rilis** → alur deployer (`check_release` → bump versi → `package` → `github_release` → verifikasi CI); manual `git tag` + `gh release create` hanya bila pemilik meminta eksplisit.",
      "- **Memori sesi** → `memory_record`/`memory_recall`/`memory_handoff`; bug tool dicatat ke memory global.",
      "",
      "## Bentuk shell",
      "",
      "Satu perintah per panggilan (tanpa rantai `&&`/`;`), pakai parameter `workdir`.",
      "Baris `△ disiplin:` berarti pola di atas terdeteksi — perbaiki cara berikutnya.",
      "",
    ].join("\n")
    try {
      fs.writeFileSync(agentsAbs, content, "utf8")
    } catch (err) {
      return jsonResult({ ok: false, path: agentsRel, error: `gagal menulis AGENTS.md: ${(err as Error).message}` })
    }
    const gitignoreAbs = path.join(dirAbs, ".gitignore")
    let gitignore: "created" | "updated" | "already" = "already"
    try {
      if (!fs.existsSync(gitignoreAbs)) {
        fs.writeFileSync(gitignoreAbs, "/AGENTS.md\n", "utf8")
        gitignore = "created"
      } else {
        const cur = fs.readFileSync(gitignoreAbs, "utf8")
        if (!cur.split("\n").some((l) => l.trim() === "/AGENTS.md" || l.trim() === "AGENTS.md")) {
          fs.writeFileSync(gitignoreAbs, cur.endsWith("\n") ? `${cur}/AGENTS.md\n` : `${cur}\n/AGENTS.md\n`, "utf8")
          gitignore = "updated"
        }
      }
    } catch {
      gitignore = "already"
    }
    return jsonResult({
      ok: true,
      path: agentsRel,
      stacks,
      gitignore,
      state_line: tuiStateLine({ ok: true, screen: `AGENTS.md tertanam (${stacks.join(", ") || "umum"})` }),
    })
  }

  // Jalur resmi satu-panggilan untuk urutan git yang paling sering
  // dirantai model di shell (status+commit): meniadakan alasan
  // `git add … && git commit … && git push …` dalam satu command.
  // Tag/push rilis tetap wilayah deployer (deployer_tag/github_release).
  const gitTool = async (input: any, ctx: any) => {
    const strIn = (v: unknown): string => (typeof v === "string" ? v.trim() : "")
    const action = strIn(input?.action)
    const gitRun = (args: string[]) =>
      runCommand({ root, program: "git", args, timeoutMs: 120000, signal: ctx?.signal, maxOutputChars: 200000 })
    if (action === "status") {
      const st = await gitRun(["status", "--short", "--branch"])
      if (st.spawnError || st.code !== 0) return jsonResult({ ok: false, error: `git status gagal${st.spawnError ? ` (${st.spawnError})` : ` (exit ${st.code})`}` })
      const lg = await gitRun(["log", "--oneline", "-3"])
      return jsonResult({
        ok: true,
        action,
        status: st.output.trim().split("\n").filter(Boolean),
        recent: lg.code === 0 ? lg.output.trim().split("\n").filter(Boolean) : [],
        state_line: `● status — ${st.output.trim().split("\n").filter(Boolean).length} baris status`,
      })
    }
    if (action === "commit") {
      const message = strIn(input?.message)
      if (!message || message.length > 500) return jsonResult({ ok: false, error: "message wajib (maks. 500 karakter)" })
      const files = (Array.isArray(input?.files) ? (input.files as unknown[]) : [])
        .map((f) => strIn(f))
        .filter((f) => f && f.length <= 300)
      if (!files.length || files.length > 100) return jsonResult({ ok: false, error: "files wajib array path non-kosong (maks. 100, mis. [\".\"] untuk semua)" })
      const add = await gitRun(["add", "--", ...files])
      if (add.spawnError || add.code !== 0) return jsonResult({ ok: false, error: `git add gagal${add.spawnError ? ` (${add.spawnError})` : ` (exit ${add.code}): ${add.output.trim().slice(-300)}`}` })
      const cm = await gitRun(["commit", "-m", message])
      if (cm.spawnError || cm.code !== 0) return jsonResult({ ok: false, error: `git commit gagal${cm.spawnError ? ` (${cm.spawnError})` : ` (exit ${cm.code}): ${cm.output.trim().slice(-300)}`}` })
      const head = await gitRun(["rev-parse", "--short", "HEAD"])
      return jsonResult({
        ok: true,
        action,
        sha: head.output.trim(),
        files,
        state_line: `● committed — ${head.output.trim()}: ${message.slice(0, 80)}`,
      })
    }
    return jsonResult({ ok: false, error: 'action harus "status" atau "commit"' })
  }

  // Rantai argv berurutan tanpa shell: pengganti resmi untuk
  // `cmd1 && cmd2 && cmd3` yang berulang di sesi (fmt→test→build).
  // Bounded anti-loop: maks 8 langkah, tiap langkah argv terstruktur
  // (tanpa interpretasi shell), berhenti di kegagalan pertama
  // kecuali continueOnError; laporan per langkah dibatasi ekornya.
  const chainTool = async (input: any, ctx: any) => {
    const rawSteps = input?.steps
    if (!Array.isArray(rawSteps) || !rawSteps.length || rawSteps.length > 8) {
      return jsonResult({ ok: false, steps: [], error: "steps wajib array 1-8 langkah argv" })
    }
    const steps: string[][] = []
    for (const s of rawSteps) {
      if (!Array.isArray(s) || !s.length || s.length > 50 || !s.every((x) => typeof x === "string" && x.length > 0 && x.length <= 500)) {
        return jsonResult({ ok: false, steps: [], error: "tiap langkah harus argv string tidak kosong (maks. 50 item, tiap item maks. 500 char)" })
      }
      steps.push(s as string[])
    }
    const perStepTimeout = clampInt(input?.timeoutMs, 120000, 1000, 600000) ?? 120000
    const continueOnError = input?.continueOnError === true
    const results: Array<{ argv: string; code: number | null; duration_ms: number; tail: string[]; timed_out: boolean }> = []
    let allOk = true
    for (const argv of steps) {
      const t0 = Date.now()
      const r = await runCommand({ root, program: argv[0], args: argv.slice(1), timeoutMs: perStepTimeout, signal: ctx?.signal, maxOutputChars: 200000 })
      const okStep = !r.spawnError && r.code === 0 && !r.timedOut && !r.aborted
      if (!okStep) allOk = false
      results.push({
        argv: argv.join(" ").slice(0, 200),
        code: r.spawnError ? null : r.code,
        duration_ms: Date.now() - t0,
        tail: (r.spawnError ? [r.spawnError] : r.output.trim().split("\n").filter(Boolean).slice(-5)),
        timed_out: r.timedOut,
      })
      if (!okStep && !continueOnError) break
    }
    return jsonResult({
      ok: allOk,
      steps: results,
      state_line: allOk
        ? `● pass — ${results.length} langkah rantai sukses`
        : `△ issues — rantai berhenti/gagal di langkah ${results.length} dari ${steps.length}`,
    })
  }

  const webfetchState = createFetchState()

  const webfetchTool = async (input: any, ctx: any) => {
    const strIn = (v: unknown): string => (typeof v === "string" ? v.trim() : "")
    const url = strIn(input?.url)
    if (!url) return jsonResult({ ok: false, error: "url wajib diisi (http/https)" })
    if (input?.method !== undefined && String(input.method).toUpperCase() !== "GET") {
      return jsonResult({ ok: false, error: "builder_webfetch hanya GET: POST tidak pernah di-retry (rawan duplikasi aksi)" })
    }
    const formatRaw = strIn(input?.format) || "markdown"
    if (formatRaw !== "markdown" && formatRaw !== "text" && formatRaw !== "html") {
      return jsonResult({ ok: false, error: 'format harus "markdown", "text", atau "html"' })
    }
    let headers: Record<string, string> | undefined
    if (input?.headers !== undefined) {
      if (!input.headers || typeof input.headers !== "object" || Array.isArray(input.headers)) {
        return jsonResult({ ok: false, error: "headers harus objek {nama: nilai}" })
      }
      headers = {}
      for (const [k, v] of Object.entries(input.headers as Record<string, unknown>)) {
        if (typeof v !== "string" || /[\r\n]/.test(k) || /[\r\n]/.test(v) || k.length > 200 || v.length > 2000) {
          return jsonResult({ ok: false, error: `header tidak valid: ${k}` })
        }
        headers[k] = v
      }
      if (Object.keys(headers).length > 50) return jsonResult({ ok: false, error: "headers maks. 50 entri" })
    }
    try {
      const r = await optimizedFetch(webfetchState, {
        url,
        format: formatRaw,
        timeoutMs: clampInt(input?.timeoutMs, 30000, 1000, 120000) ?? 30000,
        attemptTimeoutMs: clampInt(input?.attemptTimeoutMs, 0, 0, 120000) ?? 0,
        retries: clampInt(input?.retries, 2, 0, 5) ?? 2,
        baseDelayMs: clampInt(input?.baseDelayMs, 500, 0, 10000) ?? 500,
        minIntervalMs: clampInt(input?.minIntervalMs, 0, 0, 10000) ?? 0,
        maxRedirects: clampInt(input?.maxRedirects, 5, 0, 10) ?? 5,
        maxBytes: clampInt(input?.maxBytes, 200000, 1024, 2000000) ?? 200000,
        userAgent: strIn(input?.userAgent) || undefined,
        headers,
        signal: ctx?.signal,
      })
      const challenged =
        [403, 429, 503].includes(r.status) &&
        /cloudflare|just a moment|challenges\.cloudflare|enable javascript and cookies|cf-chl/i.test(
          `${r.headers.server ?? ""} ${r.text.slice(0, 4000)}`,
        )
      if (challenged && input?.browserFallback !== false) {
        const challengeHandoff = {
          state: "waiting_on_user",
          reason: "cloudflare_challenge",
          message: "Selesaikan challenge di browser, lalu panggil ulang builder_webfetch untuk URL yang sama",
          resume: { tool: "builder_webfetch", url },
        }
        // Mesin render jalur ini, berurutan: v-panda-helper
        // (bila ditemukan) backend lightpanda lebih dulu — helper V
        // resmi proyek v-panda yang sudah menangani CDP + fallback
        // evaluate-first — lalu CDP TS lama (runInLightpanda)
        // fail-open, lalu (bila biner Chromium ditemukan) helper
        // yang sama dengan backend chromium. Bila semua gagal/
        // absen, hasil direct dikembalikan dengan error
        // terstruktur, bukan diam-diam kosong.
        const browserExpr = `(() => ({
          title: document.title || "",
          url: location.href,
          html: document.documentElement ? document.documentElement.outerHTML.slice(0, 200000) : "",
          text: document.body ? document.body.innerText : "",
        }))()`
        const challengeClearedExpr = `(() => {
          const title = document.title || "";
          const text = document.body ? document.body.innerText : "";
          const head = title + " " + text.slice(0, 2000);
          const isChallenged = /just a moment|checking your browser|cloudflare/i.test(title) || /challenges\\.cloudflare\\.com|cf-chl|enable javascript and cookies/i.test(head);
          return document.readyState === "complete" && !isChallenged;
        })()`
        const fallbackTimeoutMs = Math.max(30000, clampInt(input?.timeoutMs, 30000, 1000, 120000) ?? 30000)
        type RenderOutcome =
          | { ok: true; value: { title?: string; url?: string; html?: string; text?: string } }
          | { ok: false; error: string }
        let rendered: RenderOutcome | undefined
        let via: "vpanda" | "lightpanda" | "vpanda-chromium" = "lightpanda"
        let vpandaError: string | undefined
        const helperPath = findVpandaHelper(options.vpandaHelperPath)
        if (helperPath) {
          const hv = await fetchViaVpanda({
            url,
            timeoutMs: fallbackTimeoutMs,
            helperPath,
            engineBinary: findLightpanda(options.lightpandaPath),
            signal: ctx?.signal,
            expression: browserExpr,
            waitForFunction: challengeClearedExpr,
          })
          if (hv.ok) {
            rendered = hv
            via = "vpanda"
          } else {
            vpandaError = hv.error
          }
        }
        if (!rendered) {
          const tr = await runInLightpanda({
            url,
            width: 1280,
            height: 800,
            timeoutMs: fallbackTimeoutMs,
            browserPath: options.lightpandaPath,
            signal: ctx?.signal,
            expression: browserExpr,
            waitForFunction: challengeClearedExpr,
            waitForTimeoutMs: 15000,
          })
          rendered = tr.ok
            ? { ok: true, value: (tr.value ?? {}) as { title?: string; url?: string; html?: string; text?: string } }
            : { ok: false, error: vpandaError ? `${vpandaError}; fallback CDP TS: ${tr.error}` : tr.error }
        }
        if (!rendered.ok && helperPath) {
          // Fallback terakhir: backend Chromium lewat helper yang sama
          // (helper memang bisa memilih backend per launch; v-panda
          // sendiri tidak berpindah otomatis). Hanya bila biner
          // Chromium ditemukan — di medan mini tanpa Chromium langkah
          // ini langsung terlewati dan hasil direct yang dipakai.
          const chromiumPath = findBrowser(options.browserPath)
          if (chromiumPath) {
            const cv = await fetchViaVpanda({
              url,
              timeoutMs: fallbackTimeoutMs,
              helperPath,
              engineBinary: chromiumPath,
              backend: "chromium",
              signal: ctx?.signal,
              expression: browserExpr,
              waitForFunction: challengeClearedExpr,
            })
            if (cv.ok) {
              rendered = cv
              via = "vpanda-chromium"
            } else {
              rendered = { ok: false, error: `${rendered.error}; fallback Chromium via v-panda: ${cv.error}` }
            }
          }
        }
        if (!rendered.ok) {
          const brErr = rendered.error
          return jsonResult({
            ok: false,
            status: r.status,
            url: r.url,
            content_type: r.contentType,
            headers: r.headers,
            text: r.text,
            truncated: r.truncated,
            attempts: r.attempts,
            redirects: r.redirects,
            duration_ms: r.durationMs,
            attempt_ms: r.attemptMs,
            via: "direct",
            ...(/waitForFunction timeout|timeout waiting for function/.test(brErr) ? { handoff: challengeHandoff } : {}),
            error: `HTTP ${r.status} (fallback browser gagal: ${brErr})`,
          })
        }
        const val = rendered.value
        const stillChallenged = /just a moment|checking your browser|cloudflare/i.test(val.title ?? "") || /challenges\.cloudflare\.com|cf-chl|enable javascript and cookies/i.test((val.text ?? "").slice(0, 2000))
        const maxBytes = clampInt(input?.maxBytes, 200000, 1024, 2000000) ?? 200000
        const fullText = formatRaw === "html" ? (val.html ?? "") : formatRaw === "text" ? (val.text ?? "") : htmlToMarkdown(val.html ?? val.text ?? "")
        const text = fullText.length > maxBytes ? fullText.slice(0, maxBytes) : fullText
        return jsonResult({
          ok: !stillChallenged,
          status: stillChallenged ? r.status : 200,
          url: typeof val.url === "string" && val.url ? val.url : r.url,
          content_type: via === "vpanda" ? "text/html; rendered by v-panda (Lightpanda)" : via === "vpanda-chromium" ? "text/html; rendered by v-panda (Chromium)" : "text/html; rendered by Lightpanda",
          headers: r.headers,
          text,
          truncated: fullText.length > maxBytes,
          attempts: r.attempts,
          redirects: r.redirects,
          duration_ms: r.durationMs,
          attempt_ms: r.attemptMs,
          via,
          ...(stillChallenged ? { handoff: challengeHandoff, error: "masih kena challenge Cloudflare setelah menunggu di browser" } : {}),
        })
      }
      return jsonResult({
        ok: r.status >= 200 && r.status < 400,
        status: r.status,
        url: r.url,
        content_type: r.contentType,
        headers: r.headers,
        text: r.text,
        truncated: r.truncated,
        attempts: r.attempts,
        redirects: r.redirects,
        duration_ms: r.durationMs,
        attempt_ms: r.attemptMs,
        via: "direct",
        ...(r.cached ? { cached: true } : {}),
        ...(r.extractionSource ? { extraction_source: r.extractionSource, extraction_chars: r.extractionChars, full_chars: r.fullChars } : {}),
        ...(r.status >= 400 ? { error: `HTTP ${r.status}` } : {}),
      })
    } catch (err) {
      const e = err as Error & { durationMs?: number; attemptMs?: number[] }
      return jsonResult({
        ok: false,
        error: e.message,
        ...(typeof e.durationMs === "number" ? { duration_ms: e.durationMs, attempt_ms: e.attemptMs ?? [] } : {}),
      })
    }
  }

  const wsProbeTool = async (input: any, ctx: any) => {
    const urlRaw = typeof input?.url === "string" ? input.url.trim() : ""
    if (!urlRaw) return jsonResult({ ok: false, error: "url wajib diisi (ws:// atau wss://)" })
    let sendMessage: string | Record<string, unknown> | undefined
    if (input?.sendMessage !== undefined) {
      const sm = input.sendMessage
      if (typeof sm === "string") sendMessage = sm
      else if (sm && typeof sm === "object" && !Array.isArray(sm)) sendMessage = sm as Record<string, unknown>
      else return jsonResult({ ok: false, error: "sendMessage harus string atau objek JSON" })
    }
    const r = await probeWebSocket({
      url: urlRaw,
      durationMs: clampWsDurationMs(input?.durationMs),
      maxFrames: clampWsMaxFrames(input?.maxFrames),
      includePayload: input?.includePayload === true,
      sendMessage,
      signal: ctx?.signal,
    })
    return jsonResult({ ...r })
  }

  return {
    writeFile, preview, screenshot, getErrors, setRoute, setTheme, listFiles, buildWeb, buildApk,
    checkPainter: checkPainterTool, clean: cleanTool,
    auditLayout: domAudit("layout"),
    auditSlopRendered: domAudit("slop"),
    auditContrast: domAudit("contrast"),
    auditAccessibility: domAudit("accessibility"),
    auditPerformance, auditApk,
    auditSecrets, auditSlop, auditDeps, auditWebSecurity, auditApkSecurity,
    tuiCapture, tuiKeys, tuiAudit, tuiRender, tuiGradient, tuiScreenshot, tuiThemeAudit, tuiMatrix: tuiMatrixTool, tuiStudio, webStudio, apkStudio, bench: benchTool, benchCompare: benchCompareTool, benchCmd: benchCmdTool, backtestSweep: backtestSweepTool, testCmd: testCmdTool, worktree: worktreeTool, webfetch: webfetchTool, wsProbe: wsProbeTool, agentsScaffold: agentsScaffoldTool, git: gitTool, chain: chainTool,
  }
}

export default Plugin.define({
  id: "builder",
  async setup(ctx) {
    const options = resolveOptions(ctx.options as Record<string, unknown> | undefined)
    const loc = ctx.location as any
    const root: string = loc?.project?.canonical ?? loc?.directory ?? process.cwd()
    const state: State = {
      root: String(root),
      options,
      store: new ErrorStore(),
      preview: { output: "" },
      activeGroups: new Map(),
      tuiSessions: new Map(),
      tuiShots: new Map(),
      storage: (ctx as any).storage,
    }

    if (!options.enabled) {
      console.log("[builder] nonaktif")
      return
    }
    console.log(
      `[builder] aktif (root=${state.root}, autoStart=${options.autoStart}, autoHide=${options.autoHide && !options.forceOn})`,
    )

    const tools = buildTools(state)

    // Auto-hide per grup: tool inti selalu tampil; build/audit/clean/tui/
    // bench/test disembunyikan dari request sampai niatnya terdeteksi untuk sesi
    // itu (sticky), forceOn, atau autoHide dimatikan di config. Daftar grup di
    // sini HARUS memuat semua kunci BUILDER_GROUP_TOOLS — grup yang hilang dari
    // daftar ini tidak pernah ter-restore dari storage pasca-restart server dan
    // tidak ikut /builder-on maupun /builder-off.
    const BUILDER_GROUPS: BuilderGroup[] = ["build", "audit", "clean", "tui", "bench", "test"]
    const setGroupActive = async (sessionID: string, group: BuilderGroup) => {
      if (!state.activeGroups.has(sessionID)) {
        state.activeGroups.set(sessionID, new Set())
        // Cap agar server berumur panjang tidak menimbun sesi mati.
        while (state.activeGroups.size > 500) {
          const oldest = state.activeGroups.keys().next().value
          if (oldest === undefined) break
          state.activeGroups.delete(oldest)
        }
      }
      state.activeGroups.get(sessionID)!.add(group)
      try {
        await state.storage?.set?.(`group:${sessionID}:${group}`, true)
      } catch {}
    }
    const setAllGroupsActive = async (sessionID: string, value: boolean) => {
      if (value) {
        for (const g of BUILDER_GROUPS) await setGroupActive(sessionID, g)
      } else {
        state.activeGroups.delete(sessionID)
        for (const g of BUILDER_GROUPS) {
          try {
            await state.storage?.set?.(`group:${sessionID}:${g}`, false)
          } catch {}
        }
      }
    }
    const activeGroupsFor = async (sessionID: string): Promise<Set<BuilderGroup>> => {
      // Hanya dipanggil dari hook context yang terdaftar saat
      // autoHide && !forceOn — tidak ada cabang forceOn di sini.
      const out = new Set<BuilderGroup>(state.activeGroups.get(sessionID) ?? [])
      for (const g of BUILDER_GROUPS) {
        if (out.has(g)) continue
        try {
          if ((await state.storage?.get?.(`group:${sessionID}:${g}`)) === true) {
            // Cache hit storage ke memori supaya request berikutnya
            // tidak membaca storage berulang untuk grup yang sama.
            out.add(g)
            if (!state.activeGroups.has(sessionID)) state.activeGroups.set(sessionID, new Set())
            state.activeGroups.get(sessionID)!.add(g)
          }
        } catch {}
      }
      return out
    }
    try {
      if (typeof ctx.session?.hook === "function" && options.autoHide && !options.forceOn) {
        await ctx.session.hook("context", async (event: any) => {
          const sessionID = String(event.sessionID ?? "")
          const text = extractLatestUserText(event.messages)
          for (const g of detectBuilderGroups(text)) await setGroupActive(sessionID, g)
          const active = await activeGroupsFor(sessionID)
          if (event.tools && typeof event.tools === "object") {
            for (const key of Object.keys(event.tools)) {
              if (!key.startsWith("builder_") || BUILDER_CORE_TOOLS.has(key)) continue
              const group = (Object.entries(BUILDER_GROUP_TOOLS) as [BuilderGroup, string[]][]).find(
                ([, tools]) => tools.includes(key),
              )?.[0]
              if (group && !active.has(group)) delete event.tools[key]
            }
          }
        })
      }
    } catch (err) {
      console.error("[builder] pendaftaran hook context dilewati:", err)
    }

    // Override manual per sesi: /builder-on menyalakan semua grup
    // (build/audit/clean/tui/bench). Tool inti tetap selalu tampil tanpa
    // command ini.
    try {
      if (typeof ctx.command?.transform === "function") {
        await ctx.command.transform((editor: any) => {
          editor.add({
            name: "builder-on",
            description:
              "Aktifkan semua grup builder (build/audit/clean/tui/bench) untuk sesi ini. Tool inti selalu tersedia tanpa command ini.",
            execute: async ({ sessionID, prompt, delivery }: any) => {
              await setAllGroupsActive(String(sessionID), true)
              await ctx.session.prompt({
                ...prompt,
                sessionID,
                text: `Mode builder aktif untuk sesi ini. Semua tool builder_build_*, builder_audit_*, builder_clean, builder_tui_*, dan builder_bench tersedia.\n${prompt?.text ?? ""}`,
                delivery,
              })
            },
          })
          editor.add({
            name: "builder-off",
            description:
              "Matikan lagi semua grup builder untuk sesi ini (build/audit/clean/tui/bench disembunyikan lagi; tool inti tetap tampil)",
            execute: async ({ sessionID, prompt, delivery }: any) => {
              await setAllGroupsActive(String(sessionID), false)
              await ctx.session.prompt({
                ...prompt,
                sessionID,
                text: `Semua grup builder nonaktif untuk sesi ini. Hanya tool inti yang tetap tersedia.\n${prompt?.text ?? ""}`,
                delivery,
              })
            },
          })
        })
      }
    } catch (err) {
      console.error("[builder] pendaftaran command dilewati:", err)
    }

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "builder",
        description:
          "Builder tools for UI files: validated write, painter/SVG check, preview, route/theme state, screenshot, filtered errors, listings, web/APK builds, UI + security audits",
      })
      editor.add({
        name: "write_file",
        description:
          "Write a UI/painter file inside the project after path and JS/TS syntax validation. Prefer this over generic write for UI code. Avoid generic AI-slop aesthetics (purple-blue gradients, glassmorphism everywhere, emoji icons, placeholder copy); builder_audit_slop flags them afterward.",
        input: {
          type: "object",
          properties: {
            path: { type: "string", description: "File path inside the project (relative or absolute)" },
            content: { type: "string", description: "Full file content" },
          },
          required: ["path", "content"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            path: { type: "string" },
            errors: { type: "array", items: errorItemSchema },
            error: { type: "string" },
          },
          required: ["ok", "path"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.writeFile,
      })
      editor.add({
        name: "preview",
        description:
          "Check the dev preview server, starting it from package.json when it is not running. Returns its URL.",
        input: {
          type: "object",
          properties: {
            port: { type: "integer", minimum: 1, maximum: 65535, description: "Port to check (default: config/5173)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            url: { type: "string" },
            running: { type: "boolean" },
            started: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok", "url", "running"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.preview,
      })
      editor.add({
        name: "screenshot",
        description:
          "Take a PNG screenshot of the running preview and return the image so the model can see the UI. Without url/route it uses the route/theme set by builder_set_route/builder_set_theme. Image size is clamped to a pixel budget (max 1600x1200, 1.2MP) so screenshot token cost stays bounded.",
        input: {
          type: "object",
          properties: {
            url: { type: "string", description: "Absolute http(s) URL, or a route like /canvas" },
            route: { type: "string", description: "Route on the preview server, e.g. /canvas (ignored if url given)" },
            width: { type: "integer", minimum: 240, maximum: 1600, description: "Viewport width (default: screenshotWidth option, clamped to pixel budget)" },
            height: { type: "integer", minimum: 200, maximum: 1200, description: "Viewport height (default: screenshotHeight option, clamped to pixel budget)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            file: { type: "string" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.screenshot,
      })
      editor.add({
        name: "get_errors",
        description:
          "Get current build/syntax/runtime errors as a short filtered list {file,line,message} instead of raw logs.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            errors: { type: "array", items: errorItemSchema },
          },
          required: ["ok", "errors"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.getErrors,
      })
      editor.add({
        name: "set_route",
        description:
          "Set the preview route builder_screenshot should open next (e.g. /camp/1 or /detail), so the model never guesses URLs.",
        input: {
          type: "object",
          properties: {
            route: { type: "string", description: "In-app route, e.g. /detail or /camp/1 (leading slash optional)" },
          },
          required: ["route"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            route: { type: "string" },
            error: { type: "string" },
          },
          required: ["ok", "route"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.setRoute,
      })
      editor.add({
        name: "set_theme",
        description:
          "Set the color scheme (light or dark) applied to builder_screenshot via Chrome prefers-color-scheme emulation. Test both themes without editing theme files.",
        input: {
          type: "object",
          properties: {
            theme: { type: "string", enum: ["light", "dark", "auto"], description: '"light", "dark", or "auto" to unset the stored theme' },
          },
          required: ["theme"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            theme: { type: "string" },
            error: { type: "string" },
          },
          required: ["ok", "theme"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.setTheme,
      })
      editor.add({
        name: "list_files",
        description:
          "List project files/directories as project-relative paths, respecting .gitignore on git repos, so the model knows the structure without guessing filenames. Optional ext/pattern/type narrow the listing.",
        input: {
          type: "object",
          properties: {
            dir: { type: "string", description: "Optional sub-directory to list (default: project root)" },
            ext: { type: "string", description: "Optional extension filter for files, e.g. .go (directories always included)" },
            pattern: { type: "string", description: "Optional regex matched against file/directory basenames (smart-case: insensitive unless pattern has uppercase)" },
            type: { type: "string", enum: ["file", "dir", "exec"], description: "Optional entry type filter: files only, directories only, or executable files only" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            files: { type: "array", items: { type: "string" } },
            truncated: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok", "files"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.listFiles,
      })
      editor.add({
        name: "build_web",
        description:
          "Run the production web build (build script from package.json) and report the output directory. Build logs are filtered into errors, never returned raw.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            dir: { type: "string" },
            errors: { type: "array", items: errorItemSchema },
            error: { type: "string" },
          },
          required: ["ok", "dir"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.buildWeb,
      })
      editor.add({
        name: "build_apk",
        description:
          "Build a debug/release APK (Flutter or Gradle, auto-detected) and report the APK path. Huge Gradle logs are filtered into a short errors list.",
        input: {
          type: "object",
          properties: {
            type: {
              type: "string",
              enum: ["debug", "release"],
              description: '"debug" (default) or "release"',
            },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            apk: { type: "string" },
            errors: { type: "array", items: errorItemSchema },
            error: { type: "string" },
          },
          required: ["ok", "apk"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.buildApk,
      })
      editor.add({
        name: "check_painter",
        description:
          "Validate an existing painter (JS/TS) or SVG file's syntax before preview, without modifying it. Returns {ok, valid} plus filtered errors when invalid.",
        input: {
          type: "object",
          properties: {
            path: { type: "string", description: "File path inside the project to check" },
          },
          required: ["path"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            valid: { type: "boolean" },
            checked: { type: "boolean" },
            errors: { type: "array", items: errorItemSchema },
            error: { type: "string" },
          },
          required: ["ok", "valid"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.checkPainter,
      })
      editor.add({
        name: "clean",
        description:
          "Clean generated artifacts: the detected web output dir (dist/ etc.), node_modules/.vite and other preview/build caches. Stops a plugin-started preview server first. Source files are never touched.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            removed: { type: "array", items: { type: "string" } },
            error: { type: "string" },
          },
          required: ["ok", "removed"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.clean,
      })
      editor.add({
        name: "audit_layout",
        description:
          "Audit a preview page for layout problems: horizontal overflow, clipped text, and overlapping elements. Requires a running preview and a browser.",
        input: {
          type: "object",
          properties: {
            route: { type: "string", description: "In-app route to audit, e.g. /detail (default: route set by builder_set_route)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            issues: { type: "array", items: auditIssueSchema },
            total_issues: { type: "number" },
            truncated: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok", "issues"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.auditLayout,
      })
      editor.add({
        name: "audit_slop_rendered",
        description:
          "Rendered AI-slop audit: computed-style snapshot of the preview page (fonts, gradient text, backdrop blur, decorative blur blobs, uniform border radius, centered hero, identical sibling cards, emoji icons) scored by deterministic rules. Complements builder_audit_slop (source text). Requires a running preview and a browser.",
        input: {
          type: "object",
          properties: {
            route: { type: "string", description: "In-app route to audit, e.g. /detail (default: route set by builder_set_route)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            issues: { type: "array", items: auditIssueSchema },
            total_issues: { type: "number" },
            truncated: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok", "issues"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.auditSlopRendered,
      })
      editor.add({
        name: "audit_contrast",
        description:
          "Audit text contrast ratios against WCAG thresholds (4.5:1 normal, 3:1 large text). Returns a 0-100 pass score plus issues. Requires a running preview and a browser.",
        input: {
          type: "object",
          properties: {
            route: { type: "string", description: "In-app route to audit, e.g. /detail (default: route set by builder_set_route)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            score: { type: "number" },
            issues: { type: "array", items: auditIssueSchema },
            total: { type: "number" },
            truncated: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok", "score", "issues"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.auditContrast,
      })
      editor.add({
        name: "audit_accessibility",
        description:
          "Audit a preview page for tap targets under 44px, text under 12px, and images missing alt text. Requires a running preview and a browser.",
        input: {
          type: "object",
          properties: {
            route: { type: "string", description: "In-app route to audit, e.g. /detail (default: route set by builder_set_route)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            issues: { type: "array", items: auditIssueSchema },
            total_issues: { type: "number" },
            truncated: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok", "issues"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.auditAccessibility,
      })
      editor.add({
        name: "audit_performance",
        description:
          "Report the web build output size in KB and the preview page load time in ms (current route if set by builder_set_route). For code hotspots (N+1, blocking calls) use reviewer_performance.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            bundle_kb: { type: "number" },
            load_ms: { type: "number" },
            error: { type: "string" },
          },
          required: ["ok", "bundle_kb", "load_ms"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.auditPerformance,
      })
      editor.add({
        name: "audit_apk",
        description:
          "Inspect an APK file: size in MB, granted permission names, and min/target SDK when readable (aapt2 if available, otherwise built-in AndroidManifest parser).",
        input: {
          type: "object",
          properties: { apk_path: { type: "string", description: "APK path inside the project" } },
          required: ["apk_path"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            apk_mb: { type: "number" },
            permissions: { type: "array", items: { type: "string" } },
            sdk: {
              type: "object",
              properties: { min: { type: "number" }, target: { type: "number" } },
              required: [],
              additionalProperties: false,
            },
            error: { type: "string" },
          },
          required: ["ok", "apk_mb", "permissions"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.auditApk,
      })
      editor.add({
        name: "audit_secrets",
        description:
          "Scan project files for hardcoded secrets (API keys, tokens, passwords, private keys, credential URLs). Issues carry only file/line/type — never the secret value.",
        input: {
          type: "object",
          properties: { dir: { type: "string", description: "Optional sub-directory to scan (default: project root)" } },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            issues: { type: "array", items: secretIssueSchema },
            truncated: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok", "issues"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.auditSecrets,
      })
      editor.add({
        name: "audit_slop",
        description:
          "Statically scan UI files for generic AI-slop patterns: purple-blue gradients, glassmorphism-heavy styling, emoji used as icons, placeholder copy, and generic AI marketing phrases. Design checklist (low/medium), not a verdict — deliberate brand styles may ignore it.",
        input: {
          type: "object",
          properties: { dir: { type: "string", description: "Optional sub-directory to scan (default: project root)" } },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            issues: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  file: { type: "string" },
                  line: { type: "integer", minimum: 1 },
                  type: { type: "string" },
                  severity: { type: "string", enum: ["low", "medium"] },
                },
                required: ["file", "line", "type", "severity"],
                additionalProperties: false,
              },
            },
            truncated: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok", "issues"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.auditSlop,
      })
      editor.add({
        name: "audit_deps",
        description:
          "Audit dependencies for known vulnerabilities and outdated versions: web via npm/pnpm audit+outdated, Go via go list -m -u and govulncheck when available.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            issues: { type: "array", items: depIssueSchema },
            error: { type: "string" },
          },
          required: ["ok", "issues"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.auditDeps,
      })
      editor.add({
        name: "audit_web_security",
        description:
          "Audit web security patterns: eval/innerHTML-style XSS risks, insecure http:// resources, and missing/empty CSP. Give dir for static scan, route for the running preview, or both. With a route it also runs a runtime audit in headless Chrome: actual response headers (CSP enforced vs report-only, HSTS, nosniff, framing), cookie flags set at runtime, mixed content and third-party scripts actually loaded, inline scripts/handlers and embedded frames. For hardcoded secrets use builder_audit_secrets; for general code-security patterns use reviewer_security.",
        input: {
          type: "object",
          properties: {
            route: { type: "string", description: "In-app route on the running preview to fetch (CSP + loaded scripts)" },
            dir: { type: "string", description: "Sub-directory to statically scan (default: whole project when no route)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            issues: { type: "array", items: webSecurityIssueSchema },
            error: { type: "string" },
          },
          required: ["ok", "issues"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.auditWebSecurity,
      })
      editor.add({
        name: "audit_apk_security",
        description:
          "Security-audit an APK manifest: dangerous permissions, exported components, cleartext traffic, and debuggable flag. permissions lists only the dangerous ones found.",
        input: {
          type: "object",
          properties: { apk_path: { type: "string", description: "APK path inside the project" } },
          required: ["apk_path"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            permissions: { type: "array", items: { type: "string" } },
            issues: { type: "array", items: apkSecurityIssueSchema },
            sdk: {
              type: "object",
              properties: { min: { type: "number" }, target: { type: "number" } },
              required: [],
              additionalProperties: false,
            },
            error: { type: "string" },
          },
          required: ["ok", "permissions", "issues"],
          additionalProperties: false,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.auditApkSecurity,
      })
      editor.add({
        name: "tui_capture",
        description:
          "Start a TUI app in tmux PTY (default: go run . if go.mod exists) or re-capture a session; returns screen text. sandbox:true runs in a temp dir with copied configs (config.json + JS manifests) so the real project is untouched; stop reports sandbox_changed_files. Requires tmux.",
        input: {
          type: "object",
          properties: {
            command: { type: "array", items: { type: "string" }, description: "Command argv to run in the pane (default: go run . when go.mod exists; in a sandbox the default becomes go run <project abs path>)" },
            session: { type: "string", description: "Existing session from builder_tui_capture to re-capture" },
            cols: { type: "integer", minimum: 20, maximum: 300 },
            rows: { type: "integer", minimum: 10, maximum: 100 },
            waitMs: { type: "integer", minimum: 100, maximum: 30000, description: "Settle wait, or timeout upper bound when waitFor is given (default 15000 with waitFor, else 4000)" },
            pollMs: { type: "integer", minimum: 10, maximum: 2000, description: "Screen polling interval (default 200)" },
            adaptive: { type: "boolean", description: "Back polling off x2 on unchanged screens up to maxPollMs, reset on change (default false)" },
            maxPollMs: { type: "integer", minimum: 50, maximum: 5000 },
            waitFor: { type: "string", description: "Regex (invalid regex = literal substring) expected in the plain screen; polling stops as soon as it matches, or at waitMs timeout with condition_met:false" },
            stop: { type: "boolean", description: "Kill the session after capturing (sandbox diff reported and temp dir removed)" },
            color: { type: "boolean", description: "Also return screen_ansi with ANSI color/style sequences (screen stays plain text)" },
            output: { type: "string", enum: ["full", "plain", "lines"], description: "Screen shaping: full (default; screen + screen_ansi when color), plain (plain screen only, no ANSI), lines (no screen field, line count only — context-lean capture loops)" },
            scrollbackLines: { type: "integer", minimum: 0, maximum: 10000, description: "Also capture this many history lines above the visible pane on the final capture (default 0 = visible pane only; polling/waitFor stays on the visible pane)" },
            env: { type: "object", additionalProperties: { type: "string" }, description: "Extra environment variables for the pane process, e.g. {\"TERM\":\"xterm-256color\",\"NO_COLOR\":\"1\"} to force color-profile fallbacks deterministically" },
            sandbox: { type: "boolean", description: "Run in a temp-dir sandbox with copied config files so the app cannot modify real project files (uses latest dist binary, or builds once into the sandbox for Go projects)" },
            sandboxFiles: { type: "array", items: { type: "string" }, description: "Project-relative files/dirs to copy into the sandbox (implies sandbox; default config.json + JS manifests when present)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            session: { type: "string" },
            stopped: { type: "boolean" },
            session_alive: { type: "boolean" },
            cols: { type: "number" },
            rows: { type: "number" },
            lines: { type: "number" },
            screen: { type: "string" },
            screen_ansi: { type: "string" },
            condition_met: { type: "boolean" },
            sandbox_dir: { type: "string" },
            sandbox_changed_files: { type: "array", items: { type: "string" } },
            truncated: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.tuiCapture,
      })
      editor.add({
        name: "tui_keys",
        description:
          "Send keystrokes (Enter/Down/Tab names or literal text), bracketed paste ({paste:\"...\"} for long text to modern TUIs), or SGR mouse events (wheel/click/move/drag with from_x/from_y) to a TUI session, wait, return fresh screen. Keys may be {key, repeat, intervalMs} (repeats sent as separate events, 100ms default gap; apps with slow input reads that coalesce batched bytes into one event — e.g. V term.ui — may need intervalMs 300-500 for strict sequencing). Sandbox stop reports sandbox_changed_files.",
        input: {
          type: "object",
          properties: {
            session: { type: "string", description: "Session name from builder_tui_capture" },
            keys: {
              type: "array",
              items: {
                anyOf: [
                  { type: "string" },
                  {
                    type: "object",
                    properties: {
                      key: { type: "string" },
                      paste: { type: "string", maxLength: 100000, description: "Bracketed-paste text (ignored when empty; repeat repeats the paste)" },
                      repeat: { type: "integer", minimum: 1, maximum: 100 },
                      intervalMs: { type: "integer", minimum: 0, maximum: 2000 },
                    },
                    additionalProperties: false,
                  },
                ],
              },
              description: "Keys to send, e.g. [\"Down\", \"Enter\"], [{\"key\":\"j\",\"repeat\":6},\"pagedown\"], or [{\"paste\":\"long text here\"}] for bracketed paste",
            },
            mouse: {
              type: "object",
              properties: {
                action: { type: "string", enum: ["wheel_up", "wheel_down", "click", "move", "drag"] },
                x: { type: "integer", minimum: 1, maximum: 500, description: "1-based cell column (default: session center column; drag target)" },
                y: { type: "integer", minimum: 1, maximum: 500, description: "1-based cell row (default: session center row; drag target)" },
                from_x: { type: "integer", minimum: 1, maximum: 500, description: "Drag start column (default: session center column; drag only)" },
                from_y: { type: "integer", minimum: 1, maximum: 500, description: "Drag start row (default: session center row; drag only)" },
                count: { type: "integer", minimum: 1, maximum: 50, description: "Wheel notches / repeated presses or motions (default 1)" },
                button: { type: "string", enum: ["left", "middle", "right"], description: "Mouse button for click press+release / drag hold (default left)" },
              },
              required: ["action"],
              additionalProperties: false,
            },
            resize: {
              type: "object",
              properties: {
                cols: { type: "integer", minimum: 20, maximum: 500 },
                rows: { type: "integer", minimum: 10, maximum: 300 },
              },
              additionalProperties: false,
              description: "Resize the live session window first (SIGWINCH to the app), then send keys/mouse",
            },
            waitFor: { type: "string", description: "Regex/substring expected in the plain screen after the events; wait until it appears or waitMs elapses (condition_met reports which)" },
            waitMs: { type: "integer", minimum: 0, maximum: 60000 },
            pollMs: { type: "integer", minimum: 10, maximum: 2000, description: "Screen polling interval after events (default 200)" },
            adaptive: { type: "boolean", description: "Back polling off on unchanged screens up to maxPollMs (default false)" },
            maxPollMs: { type: "integer", minimum: 50, maximum: 5000 },
            stop: { type: "boolean", description: "Kill the session after capturing (sandbox diff reported and temp dir removed)" },
            color: { type: "boolean", description: "Also return screen_ansi with ANSI color/style sequences (screen stays plain text)" },
            keyDelayMs: { type: "integer", minimum: 0, maximum: 2000, description: "Default inter-key gap for this call in ms (default 100; per-item intervalMs still wins). Raise to 300-500 for apps that coalesce fast key sequences into one event" },
            waitAfterKeysMs: { type: "integer", minimum: 0, maximum: 10000, description: "Explicit settle sleep after all events are sent, before screen polling starts (default 0). Avoids capturing a mid-redraw frame" },
            output: { type: "string", enum: ["full", "plain", "lines"], description: "Screen shaping: full (default), plain (no screen_ansi), lines (no screen field, line count only)" },
          },
          required: ["session"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            session: { type: "string" },
            stopped: { type: "boolean" },
            session_alive: { type: "boolean" },
            cols: { type: "number" },
            rows: { type: "number" },
            lines: { type: "number" },
            screen: { type: "string" },
            screen_ansi: { type: "string" },
            condition_met: { type: "boolean" },
            sandbox_dir: { type: "string" },
            sandbox_changed_files: { type: "array", items: { type: "string" } },
            truncated: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.tuiKeys,
      })
      editor.add({
        name: "tui_audit",
        description:
          "Audit a TUI screen (live session or pasted text, ANSI welcome): width overflow, garbled encoding, leftover control chars, empty screen, misaligned borders, trailing whitespace, mixed tab/space. Returns ANSI color/style stats (fg/bg counts, bold/dim/italic/underline, truecolor).",
        input: {
          type: "object",
          properties: {
            session: { type: "string", description: "Live session to capture and audit" },
            screen: { type: "string", description: "Screen text to audit instead of a live session" },
            cols: { type: "integer", minimum: 10, maximum: 500 },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            issues: { type: "array", items: auditIssueSchema },
            total_issues: { type: "number" },
            truncated: { type: "boolean" },
            lines: { type: "number" },
            cols: { type: "number" },
            colors: { type: "object", additionalProperties: true },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.tuiAudit,
      })
      editor.add({
        name: "tui_render",
        description:
          "Render a TUI screen (live builder session or pasted text, ANSI colors preserved) into a self-contained dark-terminal HTML page. Write the html to a file with builder_write_file, then preview/screenshot it to judge the TUI look visually.",
        input: {
          type: "object",
          properties: {
            session: { type: "string", description: "Live session to capture (with colors) and render" },
            screen: { type: "string", description: "Screen text to render instead of a live session (ANSI sequences honored)" },
            title: { type: "string", description: "HTML page title (default: TUI)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            html: { type: "string" },
            truncated: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.tuiRender,
      })
      editor.add({
        name: "tui_gradient",
        description:
          "Gradient-color text per character (truecolor/256) from preset/stops/from-to, horizontal|vertical|diagonal. Returns ANSI, HTML preview, color stats. language:\"go\" also returns snippet_go: dependency-free Go package (tuigradient.Text/PresetText/Gradient), e.g. paste to internal/tuigradient/gradient.go.",
        input: {
          type: "object",
          properties: {
            text: { type: "string", description: "Plain text to colorize (max 2000 chars; existing ANSI is stripped)" },
            from: { type: "string", description: "Start color hex #rrggbb (with to)" },
            to: { type: "string", description: "End color hex #rrggbb (with from)" },
            stops: { type: "array", items: { type: "string" }, description: "2-8 hex stops across the gradient (overrides from/to)" },
            preset: { type: "string", description: "Preset name: sunset, ocean, aurora, forest, ember, mono (overrides stops/from/to)" },
            direction: { type: "string", enum: ["horizontal", "vertical", "diagonal"], description: "Gradient direction (default horizontal)" },
            mode: { type: "string", enum: ["truecolor", "256"], description: "truecolor RGB sequences (default) or quantized 256-color sequences" },
            background: { type: "boolean", description: "Color the background instead of the foreground" },
            language: { type: "string", enum: ["ansi", "go"], description: "\"go\" also returns snippet_go: a stdlib-only Go tuigradient package with the same gradient logic" },
            title: { type: "string", description: "HTML preview title (default: TUI Gradient)" },
          },
          required: ["text"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            ansi: { type: "string" },
            plain: { type: "string" },
            html: { type: "string" },
            colors: { type: "object", additionalProperties: true },
            snippet_go: { type: "string" },
            presets: { type: "array", items: { type: "string" } },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.tuiGradient,
      })
      editor.add({
        name: "tui_screenshot",
        description:
          "Render a TUI screen (live builder session with colors, or pasted ANSI text) to a real PNG file (path returned) in one call — truecolor gradients included. With compare:true on a session, also reports changed lines/cells vs the previous screenshot of that session. Uses the installed headless browser; the older tui_render -> write -> preview -> screenshot chain still works.",
        input: {
          type: "object",
          properties: {
            session: { type: "string", description: "Live session to capture (with colors) and screenshot" },
            screen: { type: "string", description: "Screen text (ANSI honored) to screenshot instead of a live session" },
            outFile: { type: "string", description: "PNG path inside the project (default: temp dir)" },
            title: { type: "string" },
            width: { type: "integer", minimum: 240, maximum: 1600 },
            height: { type: "integer", minimum: 200, maximum: 1200 },
            compare: { type: "boolean", description: "Session only: diff vs previous screenshot of this session (changed lines/cells + previous file)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            file: { type: "string" },
            width: { type: "number" },
            height: { type: "number" },
            cols: { type: "number" },
            lines: { type: "number" },
            previous_file: { type: "string" },
            changed_lines: { type: "number" },
            changed_cells: { type: "number" },
            lines_before: { type: "number" },
            compare_available: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.tuiScreenshot,
      })
      editor.add({
        name: "tui_theme_audit",
        description:
          "Audit theme palettes: WCAG contrast text/accent/muted/up/down/warn vs background (status_hint vs status_bg; gradients by worst endpoint), verdicts pass>=4.5/warn>=3, protanopia/deuteranopia sim of up/down/warn. Input: inline themes, single palette, or project JSON file.",
        input: {
          type: "object",
          properties: {
            themes: { type: "object", additionalProperties: true, description: "Map theme name -> palette {background, text, accent, muted, up, down, warn, status_hint, status_bg}; values are hex strings or hex arrays (gradient endpoints)" },
            palette: { type: "object", additionalProperties: true, description: "Single palette (name via name input)" },
            name: { type: "string", description: "Name for a single palette (default: default)" },
            themesFile: { type: "string", description: "Project-relative JSON file holding {themes:{...}} or a direct name->palette map" },
            defaultBackground: { type: "string", description: "Assumed background hex for themes without one (default #000000; assumption is reported per theme)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            thresholds: { type: "object", additionalProperties: true },
            themes: { type: "array", items: { type: "object", additionalProperties: true } },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.tuiThemeAudit,
      })
      editor.add({
        name: "web_studio",
        description:
          "Web Studio (pilot): one-shot orchestration over the existing preview/screenshot/audit/build tools — ensure preview (or use an explicit url), screenshot, run selected audits (layout/contrast/accessibility/performance/web_security/secrets/slop, deps on request), optional web build. Audit errors are reported per audit; findings are the report content, not studio failures — unless failOnSlop is set, which withholds the optional build and reports fix suggestions (no auto-fixes).",
        input: {
          type: "object",
          properties: {
            url: { type: "string", description: "Explicit http(s) target (screenshot only; DOM audits follow project preview+route)" },
            route: { type: "string", description: "Route to set/audit (default: saved route or /)" },
            port: { type: "integer", minimum: 1, maximum: 65535 },
            preview: { type: "boolean", description: "Force preview ensure even with explicit url (default false when url given)" },
            screenshot: { type: "boolean", description: "Capture a PNG screenshot (default true)" },
            width: { type: "integer" },
            height: { type: "integer" },
            audits: { type: "array", items: { type: "string" }, description: "Subset of layout|contrast|accessibility|performance|web_security|secrets|slop|slop_rendered|deps" },
            dir: { type: "string", description: "Subdir for static audits (secrets/slop/web_security)" },
            build: { type: "boolean", description: "Also run builder_build_web at the end (default false)" },
            failOnSlop: { type: "boolean", description: "Treat slop findings at/above slopThreshold as studio failure and withhold the optional build (default false)" },
            slopThreshold: { type: "string", description: "low | medium (default medium; low also gates low-severity findings)" },
            knownSlopFailures: { type: "array", items: { type: "string" }, description: "Accepted known slop issue keys 'type|file' treated as baseline debt (never reported clean)" },
            acceptKnownSlop: { type: "boolean", description: "Proceed despite baseline-only slop findings; verdict passed_with_known_failures and ok stays false (default false)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            url: { type: "string" },
            route: { type: "string" },
            screenshot: { type: "string" },
            audits: { type: "object", additionalProperties: true },
            build: { type: "object", additionalProperties: true },
            errors: { type: "array", items: { type: "string" } },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.webStudio,
      })
      editor.add({
        name: "apk_studio",
        description:
          "APK Studio (pilot): build APK (default) or reuse the latest found, static audit (manifest/permissions/size) + APK security audit, and an honest runtime detection (adb/device presence only — no fabricated runtime screenshots). failOnSlop scans the source before building and withholds the build when triggered, with fix suggestions only.",
        input: {
          type: "object",
          properties: {
            type: { type: "string", description: "debug | release (default debug)" },
            build: { type: "boolean", description: "Build first (default true); false reuses the latest APK in build output" },
            audit: { type: "boolean", description: "Run audit_apk + audit_apk_security (default true)" },
            failOnSlop: { type: "boolean", description: "Scan source slop before building; withhold the build when findings reach slopThreshold (default false)" },
            slopThreshold: { type: "string", description: "low | medium (default medium; low also gates low-severity findings)" },
            knownSlopFailures: { type: "array", items: { type: "string" }, description: "Accepted known slop issue keys 'type|file' treated as baseline debt (never reported clean)" },
            acceptKnownSlop: { type: "boolean", description: "Proceed despite baseline-only slop findings; verdict passed_with_known_failures and ok stays false (default false)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            type: { type: "string" },
            apk: { type: "string" },
            apk_mb: { type: "number" },
            audit: { type: "object", additionalProperties: true },
            audit_security: { type: "object", additionalProperties: true },
            runtime: { type: "object", additionalProperties: true },
            errors: { type: "array", items: { type: "string" } },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.apkStudio,
      })
      editor.add({
        name: "tui_studio",
        description:
          "TUI Studio (pilot): one-shot orchestration for terminal UIs in common languages (go/rust/python/typescript/node/v). Auto-detects a run preset from project markers or takes an explicit command, captures the live screen, audits it, optionally sends keys, runs persistent multi-capture steps (capture→events/resize→wait→capture in one session), screenshots, and runs the size/theme matrix; returns one report. The tmux capture layer is language-agnostic (Go Bubble Tea, Rust ratatui, Python Textual, TS OpenTUI all render ANSI). Optional failOnSlop gate marks the report failed and lists fix suggestions; nothing is auto-fixed.",
        input: {
          type: "object",
          properties: {
            dir: { type: "string", description: "Project subdir for preset detection (default: project root; execution cwd stays project root — subdir needs explicit command)" },
            lang: { type: "string", description: "go | rust | python | typescript | node | v | auto (default auto-detect)" },
            command: { type: "array", items: { type: "string" }, description: "Explicit run command array; overrides the detected preset" },
            cols: { type: "integer", minimum: 20, maximum: 300 },
            rows: { type: "integer", minimum: 10, maximum: 100 },
            waitMs: { type: "integer", minimum: 100, maximum: 30000 },
            waitFor: { type: "string", description: "Wait until screen text matches this pattern/substring" },
            keys: { type: "array", items: { anyOf: [{ type: "string" }, { type: "object", additionalProperties: true }] }, description: "Optional key/mouse steps forwarded to builder_tui_keys (strings like \"Down\", {key, repeat, intervalMs} objects, {paste} bracketed paste; mouse supports drag with from_x/from_y)" },
            mouse: { type: "object", additionalProperties: true },
            steps: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  label: { type: "string" },
                  keys: { type: "array", items: { anyOf: [{ type: "string" }, { type: "object", additionalProperties: true }] } },
                  mouse: { type: "object", additionalProperties: true },
                  resize: { type: "object", properties: { cols: { type: "integer", minimum: 20, maximum: 500 }, rows: { type: "integer", minimum: 10, maximum: 300 } }, additionalProperties: false },
                  waitFor: { type: "string" },
                  waitMs: { type: "integer", minimum: 100, maximum: 30000 },
                  screenshot: { type: "boolean", description: "Capture a PNG screenshot after this step (default false)" },
                },
                additionalProperties: false,
              },
              description: "Persistent multi-capture steps in ONE session: capture → step events/resize → wait → capture again (1-20 steps). Mutually exclusive with top-level keys/mouse; matrix still uses top-level keys/mouse per fresh session",
            },
            keyDelayMs: { type: "integer", minimum: 0, maximum: 2000, description: "Default inter-key gap forwarded to key steps (default 100)" },
            waitAfterKeysMs: { type: "integer", minimum: 0, maximum: 10000, description: "Settle sleep after key/mouse steps before capture polling (default 0)" },
            output: { type: "string", enum: ["full", "plain", "lines"], description: "Screen shaping for the report and step screens: full (default), plain, lines (no screen fields, counts only)" },
            env: { type: "object", additionalProperties: true },
            screenshot: { type: "boolean", description: "Capture a PNG screenshot of the screen (default true)" },
            matrix: { type: "boolean", description: "Also run the size/theme matrix (default: only when sizes/themes given)" },
            sizes: { type: "array", items: { type: "object", additionalProperties: true } },
            themes: { type: "array", items: { type: "object", additionalProperties: true } },
            goldenDir: { type: "string" },
            keepSession: { type: "boolean", description: "Keep the tmux session alive after the report (default false)" },
            failOnSlop: { type: "boolean", description: "Mark the report failed when slop findings reach slopThreshold; suggestions only, no auto-fixes (default false)" },
            slopThreshold: { type: "string", description: "low | medium (default medium; TUI slop findings are low, so set low to gate them)" },
            knownSlopFailures: { type: "array", items: { type: "string" }, description: "Accepted known slop issue keys 'type|file' treated as baseline debt (never reported clean)" },
            acceptKnownSlop: { type: "boolean", description: "Proceed despite baseline-only slop findings; verdict passed_with_known_failures and ok stays false (default false)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            lang: { type: "string" },
            preset_source: { type: "string" },
            command: { type: "array", items: { type: "string" } },
            session: { type: "string" },
            session_kept: { type: "boolean" },
            stopped: { type: "boolean" },
            steps: { type: "array", items: { type: "object", additionalProperties: true } },
            lines: { type: "number" },
            screen: { type: "string" },
            audit: { type: "object", additionalProperties: true },
            screenshot: { type: "string" },
            matrix: { type: "object", additionalProperties: true },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.tuiStudio,
      })
      editor.add({
        name: "bench",
        description:
          "Run Go benchmarks (go test -bench -benchmem, ≥5 samples) with per-benchmark aggregates: median/min/mean ns/op, CV + noisy flag (CV>30%), median B/op + allocs/op (primary metric). For TUI frame-cost regressions.",
        input: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Benchmark regex (default: .)" },
            pkg: { type: "string", description: "Package pattern (default: ./...)" },
            count: { type: "integer", minimum: 1, maximum: 10, description: "Samples per benchmark (default 5, minimum enforced 5)" },
            timeoutMs: { type: "integer", minimum: 10000, maximum: 600000 },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            rows: { type: "array", items: { type: "object", additionalProperties: true } },
            summary: { type: "object", additionalProperties: true },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.bench,
      })
      editor.add({
        name: "bench_compare",
        description:
          "Compare Go benchmarks between refs (default HEAD~1 vs HEAD) in isolated worktrees, equal samples: benchstat-style median ns/op deltas + CV/noisy, B/op + allocs/op deltas, allocation-regression gate. Optional top-15 pprof (CPU/mem, self/total) from head run.",
        input: {
          type: "object",
          properties: {
            baseRef: { type: "string", description: "Base git ref (default HEAD~1)" },
            headRef: { type: "string", description: "Head git ref (default HEAD)" },
            pattern: { type: "string", description: "Benchmark regex (default: .)" },
            pkg: { type: "string", description: "Package pattern (default: ./...)" },
            count: { type: "integer", minimum: 1, maximum: 10, description: "Samples per benchmark, same for both refs (default 5, minimum enforced 5)" },
            timeoutMs: { type: "integer", minimum: 10000, maximum: 600000 },
            pprof: { type: "boolean", description: "Collect top-15 cpu/mem pprof functions from the head run (default true)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            base_ref: { type: "string" },
            head_ref: { type: "string" },
            samples_per_benchmark: { type: "number" },
            comparisons: { type: "array", items: { type: "object", additionalProperties: true } },
            regressions_allocs: { type: "array", items: { type: "string" } },
            pprof_cpu_top: { type: "array", items: { type: "string" } },
            pprof_mem_top: { type: "array", items: { type: "string" } },
            pprof_errors: { type: "array", items: { type: "string" } },
            gate: { type: "string" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.benchCompare,
      })
      editor.add({
        name: "bench_cmd",
        description:
          "Time an arbitrary argv command (no shell) over repeated runs with warmup discarded and outlier exclusion (modified z-score/MAD): median/min/mean/stddev in ms, plus an optional compare command with median delta vs main. Optional prepare argv runs untimed before every execution.",
        input: {
          type: "object",
          properties: {
            command: { type: "array", items: { type: "string" }, description: "Argv to time, e.g. [\"node\", \"script.js\"]" },
            compare: { type: "array", items: { type: "string" }, description: "Optional second argv compared against main (median delta %)" },
            prepare: { type: "array", items: { type: "string" }, description: "Optional untimed argv run before every execution" },
            runs: { type: "integer", minimum: 3, maximum: 30, description: "Timed runs (default 7)" },
            warmup: { type: "integer", minimum: 0, maximum: 5, description: "Untimed warmup executions discarded from stats (default 1)" },
            timeoutMs: { type: "integer", minimum: 1000, maximum: 300000, description: "Per-execution timeout (default 60000)" },
          },
          required: ["command"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            runs: { type: "number" },
            warmup: { type: "number" },
            main: { type: "object", additionalProperties: true },
            compare: { type: "object", additionalProperties: true },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.benchCmd,
      })
      editor.add({
        name: "test_cmd",
        description:
          "Run the test suite or typecheck as an argv command (no shell) and return a structured summary only: ok, kind, exit code, duration, passed/failed/skipped/total counts, and capped failure lines. Passing output is parsed streaming and never loaded whole. Without command, auto-detects go test / package.json scripts.test / pytest, or go vet / local tsc --noEmit for kind typecheck.",
        input: {
          type: "object",
          properties: {
            command: { type: "array", items: { type: "string" }, description: "Explicit argv, e.g. [\"go\", \"test\", \"./...\"] or [\"npm\", \"test\"] (default: auto-detect)" },
            kind: { type: "string", enum: ["test", "typecheck"], description: "What is being run (default test); affects auto-detection only" },
            timeoutMs: { type: "integer", minimum: 1000, maximum: 600000, description: "Timeout in ms (default 300000)" },
            maxFailures: { type: "integer", minimum: 1, maximum: 100, description: "Failure lines to keep (default 20)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            kind: { type: "string" },
            command: { type: "string" },
            code: { type: ["number", "null"] },
            duration_ms: { type: "number" },
            timed_out: { type: "boolean" },
            aborted: { type: "boolean" },
            passed: { type: ["number", "null"] },
            failed: { type: ["number", "null"] },
            skipped: { type: ["number", "null"] },
            total: { type: ["number", "null"] },
            failures: { type: "array", items: { type: "string" } },
            failures_truncated: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok", "kind", "command", "code", "duration_ms", "timed_out", "aborted", "passed", "failed", "skipped", "total", "failures", "failures_truncated"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.testCmd,
      })
      editor.add({
        name: "backtest_sweep",
        description:
          "Sweep a backtest CLI over a config grid (dotted paths) on a temp config copy (original untouched): runs latest dist binary (or builds once) per symbol, returns compact table (trades, winrate, median/avg return, TP1 rate, invalidations, split-half + overfit flag, optional fee scenarios).",
        input: {
          type: "object",
          properties: {
            symbols: { type: "array", items: { type: "string" }, description: "Pairs to sweep, e.g. [\"BNB/IDR\",\"BTC/IDR\"] (max 20)" },
            grid: { type: "object", additionalProperties: true, description: "Config overrides: dotted path -> scalar values, e.g. {\"signal.zone_pct\":[2,3],\"signal.require_sma200\":[true,false]} (max 6 dims, cartesian cap 64 combos)" },
            feeScenarios: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  buyFeeRate: { type: "number", minimum: 0, maximum: 0.1 },
                  sellFeeRate: { type: "number", minimum: 0, maximum: 0.1 },
                },
                required: ["name", "buyFeeRate", "sellFeeRate"],
                additionalProperties: false,
              },
              description: "Fee scenarios applied per trade on top of the base run (default: one zero-fee base scenario)",
            },
            binary: { type: "string", description: "Executable inside the project (default: latest dist binary, else one-time Go build into temp)" },
            configPath: { type: "string", description: "Config file inside the project to copy and override (default config.json)" },
            splitHalf: { type: "boolean", description: "Split trades at the midpoint date and flag overfit risk (default true)" },
            timeoutMs: { type: "integer", minimum: 10000, maximum: 600000 },
            outFile: { type: "string", description: "Optional artifact path inside the project (.json or .csv) receiving the full rows" },
          },
          required: ["symbols"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            rows: { type: "array", items: { type: "object", additionalProperties: true } },
            errors: { type: "array", items: { type: "string" } },
            out_file: { type: "string" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.backtestSweep,
      })
      editor.add({
        name: "tui_matrix",
        description:
          "Theme×size×scenario matrix over live TUI sessions: per cell starts app sandboxed (theme env/config patch), applies key/mouse scenarios, audits width overflow, counts ANSI bytes, optional screenshots+golden compare. One row per cell; fails on overflow.",
        input: {
          type: "object",
          properties: {
            command: { type: "array", items: { type: "string" }, description: "Command argv per cell (default: go run / script detection like tui_capture)" },
            themes: {
              type: "array",
              items: {
                anyOf: [
                  { type: "string" },
                  {
                    type: "object",
                    properties: {
                      name: { type: "string" },
                      env: { type: "object", additionalProperties: { type: "string" } },
                      configPatch: { type: "object", additionalProperties: true, description: "Dotted-path overrides applied to the sandboxed config.json copy, e.g. {\"theme\":\"aurora\"}" },
                    },
                    required: ["name"],
                    additionalProperties: false,
                  },
                ],
              },
              description: "Themes to try (default: one unnamed run)",
            },
            sizes: {
              type: "array",
              items: {
                type: "object",
                properties: { cols: { type: "integer", minimum: 20, maximum: 500 }, rows: { type: "integer", minimum: 10, maximum: 300 } },
                additionalProperties: false,
              },
              description: "Terminal sizes (default 80x24)",
            },
            scenarios: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  keys: { type: "array", items: { anyOf: [{ type: "string" }, { type: "object", additionalProperties: true }] } },
                  mouse: { type: "object", additionalProperties: true },
                  waitFor: { type: "string" },
                },
                additionalProperties: false,
              },
              description: "Key/mouse scenarios applied per cell (default: one empty scenario)",
            },
            env: { type: "object", additionalProperties: { type: "string" }, description: "Base env merged under each theme's env" },
            sandbox: { type: "boolean", description: "Force sandboxing for every cell (theme configPatch implies it)" },
            sandboxFiles: { type: "array", items: { type: "string" } },
            waitMs: { type: "integer", minimum: 100, maximum: 30000 },
            screenshot: { type: "boolean", description: "Also render a PNG per cell (to goldenDir as <theme>-<cols>x<rows>-<n>.png, else temp)" },
            goldenDir: { type: "string", description: "Project-relative dir for golden PNGs (existing files are compared byte-for-byte, then overwritten)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            cells: { type: "number" },
            failures: { type: "number" },
            rows: { type: "array", items: { type: "object", additionalProperties: true } },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.tuiMatrix,
      })
      editor.add({
        name: "webfetch",
        description:
          "GET-only URL fetch optimized for model context: retries+backoff (network/429/502/503/504), total/per-attempt timeouts, per-host rate limit, cookie jar, bounded redirects, byte cap. Cloudflare challenge: one rendered retry via Lightpanda over CDP when installed (browserFallback:false disables; without Lightpanda the direct result is returned with a structured error). Returns status, final URL, headers, text (markdown|text|html) + via:direct|lightpanda. URL credentials rejected; direct path executes no JS (scripts stripped); uncleared Cloudflare challenges return a structured handoff (waiting_on_user) for manual completion and retry.",
        input: {
          type: "object",
          properties: {
            url: { type: "string", description: "http/https URL to fetch" },
            format: { type: "string", enum: ["markdown", "text", "html"], description: "Output format (default markdown)" },
            timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 },
            attemptTimeoutMs: { type: "integer", minimum: 0, maximum: 120000, description: "Per-attempt timeout (0 = follow total timeout)" },
            retries: { type: "integer", minimum: 0, maximum: 5, description: "Extra attempts after the first (default 2)" },
            baseDelayMs: { type: "integer", minimum: 0, maximum: 10000 },
            minIntervalMs: { type: "integer", minimum: 0, maximum: 10000, description: "Minimum spacing between requests to the same origin" },
            maxRedirects: { type: "integer", minimum: 0, maximum: 10 },
            maxBytes: { type: "integer", minimum: 1024, maximum: 2000000 },
            userAgent: { type: "string" },
            headers: { type: "object", additionalProperties: { type: "string" } },
            browserFallback: { type: "boolean", description: "On a detected Cloudflare challenge (403/429/503), retry once via Lightpanda (CDP) and wait out the challenge (default true; needs a local lightpanda binary)" },
          },
          required: ["url"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            status: { type: "number" },
            url: { type: "string" },
            content_type: { type: "string" },
            headers: { type: "object", additionalProperties: true },
            text: { type: "string" },
            truncated: { type: "boolean" },
            attempts: { type: "number" },
            redirects: { type: "number" },
            via: { type: "string" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.webfetch,
      })
      editor.add({
        name: "ws_probe",
        description:
          "Bounded WebSocket probe for ws:// or wss:// endpoints (separate from builder_webfetch, which is HTTP GET only): opens one connection, optionally sends one explicit initial message, listens for a bounded duration/frame count, then closes. No reconnect. Frame payloads are returned only with includePayload:true (capped). URL credentials rejected.",
        input: {
          type: "object",
          properties: {
            url: { type: "string", description: "ws:// or wss:// endpoint URL" },
            durationMs: { type: "integer", minimum: 500, maximum: 30000, description: "Listen duration (default 5000)" },
            maxFrames: { type: "integer", minimum: 1, maximum: 20, description: "Max frames to keep (default 10)" },
            sendMessage: { description: "Optional one initial message: string, or object serialized as JSON (max 16384 chars)" },
            includePayload: { type: "boolean", description: "Include text frame payloads, capped (default false: kind+bytes only)" },
          },
          required: ["url"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            url: { type: "string" },
            connected: { type: "boolean" },
            protocol: { type: "string" },
            sent: { type: "boolean" },
            duration_ms: { type: "number" },
            frames: { type: "array", items: { type: "object", additionalProperties: true } },
            frames_truncated: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.wsProbe,
      })
      editor.add({
        name: "worktree",
        description:
          "Manage git worktrees for isolated parallel work: create a detached worktree beside the main repo (sibling <repo>-<name>), list them, or remove one (registered check first; force only on request). Keeps parallel agents/subagents from editing the same working tree.",
        input: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["create", "list", "remove"] },
            name: { type: "string", description: "Worktree slug [a-z0-9][a-z0-9_-]{0,40}, e.g. fix-sesi-1 (create/remove)" },
            ref: { type: "string", description: "Git ref to detach at (create, default HEAD)" },
            force: { type: "boolean", description: "Allow removing a dirty worktree (remove only)" },
          },
          required: ["action"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            action: { type: "string" },
            name: { type: "string" },
            path: { type: "string" },
            ref: { type: "string" },
            main: { type: "string" },
            worktrees: { type: "array", items: { type: "object", additionalProperties: true } },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.worktree,
      })
      editor.add({
        name: "agents_scaffold",
        description:
          "Plant a project-local AGENTS.md mapping tasks to tools: detects the stack from marker files (go.mod/Cargo.toml/package.json/pyproject.toml), writes the mapping (read/edit tools, builder_test_cmd for targeted tests, CI for full suites, reviewer_/deployer_/memory_ flows), refuses to overwrite an existing AGENTS.md unless force:true, and ensures /AGENTS.md is in the project's .gitignore. Idempotent gitignore handling; read-only detection first, one file written.",
        input: {
          type: "object",
          properties: {
            path: { type: "string", description: "Project-relative target directory (default: project root)" },
            force: { type: "boolean", description: "Overwrite an existing AGENTS.md (default false)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            path: { type: "string" },
            stacks: { type: "array", items: { type: "string" } },
            gitignore: { type: "string" },
            state_line: { type: "string" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.agentsScaffold,
      })
      editor.add({
        name: "git",
        description:
          "One-call sanctioned git sequences that models otherwise chain in shell: action status (short status + last 3 commits) and commit (stage the listed files, then commit with message — argv only, no shell). Use this instead of `git add … && git commit …` chains. Release tagging/publishing stays with deployer (deployer_tag/github_release).",
        input: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["status", "commit"] },
            files: { type: "array", items: { type: "string" }, description: "Files to stage for commit (required for commit; [\".\"] stages everything — be deliberate)" },
            message: { type: "string", description: "Commit message (required for commit, max 500 chars)" },
          },
          required: ["action"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            action: { type: "string" },
            sha: { type: "string" },
            files: { type: "array", items: { type: "string" } },
            status: { type: "array", items: { type: "string" } },
            recent: { type: "array", items: { type: "string" } },
            state_line: { type: "string" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.git,
      })
      editor.add({
        name: "chain",
        description:
          "Run a bounded sequence of argv steps (no shell) in order — the sanctioned replacement for chained shell commands like `gofmt && v test && v build` in repetitive work loops. Max 8 steps, stops at the first failure unless continueOnError:true; returns per-step code/duration/output tail. Each step is a structured argv array, never shell-parsed.",
        input: {
          type: "object",
          properties: {
            steps: { type: "array", items: { type: "array", items: { type: "string" } }, description: "Ordered argv steps, e.g. [[\"gofmt\",\"-w\",\"vtui\"],[\"v\",\"test\",\"vtui/\"]] (1-8 steps)" },
            timeoutMs: { type: "integer", minimum: 1000, maximum: 600000, description: "Per-step timeout (default 120000)" },
            continueOnError: { type: "boolean", description: "Keep running later steps after a failure (default false)" },
          },
          required: ["steps"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            steps: { type: "array", items: { type: "object", additionalProperties: true } },
            state_line: { type: "string" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "builder", codemode: true },
        execute: tools.chain,
      })
    })

    // Tangkap error dari tool shell (mis. npm run build) untuk builder_get_errors.
    try {
      if (typeof ctx.tool.hook === "function") {
        await ctx.tool.hook("execute.after", (event: any) => {
          try {
            if (event.tool !== "shell" && event.tool !== "bash") return
            const text =
              event.status === "completed"
                ? resultText(event.result)
                : event.error?.message
            if (!text) return
            const parsed = parseErrors(text, state.root)
            if (parsed.length) state.store.add(parsed)
          } catch {
            // hook tidak boleh menggagalkan tool call lain
          }
        })
      }
    } catch (err) {
      console.error("[builder] pendaftaran hook shell dilewati:", err)
    }

    return async () => {
      stopPreview(state.preview)
      // Tunggu kill selesai: cleanup fire-and-forget bisa kalah dari
      // keluarnya host dan meninggalkan sesi tmux yatim selamanya.
      const sandboxDirs = [...state.tuiSessions.values()].flatMap((m) => (m.sandbox ? [m.sandbox.dir] : []))
      await Promise.all([...state.tuiSessions.keys()].map((name) => killTuiSession(name, state.root).catch(() => {})))
      state.tuiSessions.clear()
      for (const dir of sandboxDirs) {
        try {
          fs.rmSync(dir, { recursive: true, force: true })
        } catch {}
      }
    }
  },
})
