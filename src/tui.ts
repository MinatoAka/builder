import * as crypto from "node:crypto"
import { runCommand } from "./build.ts"
import { findExecutable } from "./screenshot.ts"

// Dukungan TUI (terminal UI) untuk proyek CLI/TUI Go: jalankan aplikasi
// di sesi tmux (PTY sungguhan), tangkap snapshot layarnya, kirim key,
// dan audit snapshot itu untuk overflow/garbling — padanan terminal
// dari builder_screenshot untuk web.

export interface TuiAuditIssue {
  line: number
  type: string
  severity: "high" | "medium" | "low"
  message: string
  width?: number
  limit?: number
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function findTmux(): string | undefined {
  return findExecutable("tmux")
}

/**
 * Lebar tampilan per grapheme cluster: combining mark/ZWJ/modifier
 * tidak menambah lebar (keluarga emoji ZWJ dihitung sekali sebagai
 * lebar base-nya), CJK/emoji lebar 2, tab melebar ke kelipatan 8
 * berikutnya. Per code point lama menghitung emoji majemuk berlebih
 * dan memicu false overflow pada TUI normal.
 */
export function displayWidth(line: string): number {
  const isCombining = (cp: number): boolean =>
    (cp >= 0x0300 && cp <= 0x036f) || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0x1f3fb && cp <= 0x1f3ff)
  const isWideBase = (cp: number): boolean =>
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x2fffd)

  let segments: string[]
  const Segmenter = (Intl as any).Segmenter as any
  if (typeof Segmenter === "function") {
    try {
      segments = [...new Segmenter(undefined, { granularity: "grapheme" }).segment(line)].map((s: any) => String(s.segment))
    } catch {
      segments = [...line]
    }
  } else {
    segments = [...line]
  }

  let width = 0
  for (const seg of segments) {
    if (seg === "\t") {
      width += 8 - (width % 8)
      continue
    }
    const bases = [...seg]
      .map((ch) => ch.codePointAt(0) ?? 0)
      .filter((cp) => !isCombining(cp))
    if (!bases.length) continue
    width += isWideBase(bases[0]) ? 2 : 1
  }
  return width
}

/** Buang semua escape sequence ANSI (CSI/OSC/ESC tunggal) — teks polos untuk pengukuran lebar. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "")
}

export interface AnsiColorStats {
  fg_colors: number
  bg_colors: number
  truecolor: boolean
  bold: boolean
  dim: boolean
  italic: boolean
  underline: boolean
}

/** Statistik warna/style ANSI dari teks capture berwarna (capture -e). */
export function ansiColorStats(text: string): AnsiColorStats {
  const fg = new Set<string>()
  const bg = new Set<string>()
  let truecolor = false
  let bold = false
  let dim = false
  let italic = false
  let underline = false
  const re = /\u001b\[([0-9;]*)m/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const codes = (m[1] || "0").split(";").filter(Boolean).map((n) => Number(n))
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i]
      // Statistik menghitung warna yang PERNAH dipakai layar — kode
      // reset/default tidak mengurangi hitungan.
      if (c === 1) bold = true
      else if (c === 2) dim = true
      else if (c === 3) italic = true
      else if (c === 4) underline = true
      else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) fg.add(`s${c}`)
      else if ((c >= 40 && c <= 47) || (c >= 100 && c <= 107)) bg.add(`s${c}`)
      else if ((c === 38 || c === 48) && codes[i + 1] === 5 && codes[i + 2] !== undefined) {
        ;(c === 38 ? fg : bg).add(`256:${codes[i + 2]}`)
        i += 2
      } else if ((c === 38 || c === 48) && codes[i + 1] === 2 && codes[i + 2] !== undefined) {
        ;(c === 38 ? fg : bg).add(`rgb:${codes[i + 2]},${codes[i + 3] ?? 0},${codes[i + 4] ?? 0}`)
        truecolor = true
        i += 4
      }
    }
  }
  return { fg_colors: fg.size, bg_colors: bg.size, truecolor, bold, dim, italic, underline }
}

export function auditTuiText(
  text: string,
  cols: number,
): { issues: TuiAuditIssue[]; lines: number; colors: AnsiColorStats } {
  const colors = ansiColorStats(text)
  const plain = stripAnsi(text)
  const lines = plain.split("\n")
  const issues: TuiAuditIssue[] = []
  let fullWidthCount = 0
  let fullWidthFirstLine = 0
  let trailingWsCount = 0
  let trailingWsFirstLine = 0
  let tabIndentLines = 0
  let spaceIndentLines = 0
  const borderEdges = new Map<number, number>() // lebar kanan -> baris pertama

  lines.forEach((line, idx) => {
    const lineNo = idx + 1
    if (line.includes("\uFFFD")) {
      issues.push({ line: lineNo, type: "garbled", severity: "medium", message: "mengandung karakter pengganti U+FFFD (encoding rusak)" })
    }
    // sisa control char selain tab setelah capture plain (ESC dll.)
    if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(line)) {
      issues.push({ line: lineNo, type: "control_chars", severity: "low", message: "mengandung karakter kontrol tersisa" })
    }
    if (/[ \t]$/.test(line) && line.trim()) {
      trailingWsCount++
      if (!trailingWsFirstLine) trailingWsFirstLine = lineNo
    }
    if (/^\t/.test(line)) tabIndentLines++
    else if (/^ {2,}\S/.test(line)) spaceIndentLines++
    // Baris kotak: diawali border kiri dan diakhiri border kanan —
    // semua baris dalam satu kotak harus berbagi lebar kanan yang sama.
    if (/^\s*[│├└┌║]/.test(line) && /[│┤┘┐║]\s*$/.test(line)) {
      const edge = displayWidth(line.trimEnd())
      if (!borderEdges.has(edge)) borderEdges.set(edge, lineNo)
    }
    const w = displayWidth(line)
    if (w > cols) {
      issues.push({
        line: lineNo,
        type: "overflow",
        severity: "medium",
        message: `baris selebar ${w} kolom melebihi lebar terminal ${cols}`,
        width: w,
        limit: cols,
      })
    } else if (w === cols && /[\p{L}\p{N}]/u.test(line)) {
      // Hanya baris berisi huruf/angka yang dihitung: garis pemisah
      // full-width (────, ════) adalah gaya chrome normal, bukan temuan.
      fullWidthCount++
      if (!fullWidthFirstLine) fullWidthFirstLine = lineNo
    }
  })

  if (fullWidthCount >= 3) {
    issues.push({
      line: fullWidthFirstLine,
      type: "full_width_lines",
      severity: "low",
      message: `${fullWidthCount} baris tepat selebar terminal — periksa apakah ada yang terpotong/ter-wrap tanpa disengaja`,
      width: cols,
      limit: cols,
    })
  }

  if (borderEdges.size > 1) {
    const edges = [...borderEdges.entries()]
    issues.push({
      line: edges[0][1],
      type: "border_misalignment",
      severity: "medium",
      message: `border kotak tidak sejajar: lebar kanan baris berbeda-beda (${edges.map(([w]) => w).join(", ")} kolom) — periksa padding/format isi kotak`,
    })
  }
  if (trailingWsCount >= 3) {
    issues.push({
      line: trailingWsFirstLine,
      type: "trailing_whitespace",
      severity: "low",
      message: `${trailingWsCount} baris berakhiran spasi/tab — bersihkan agar tidak mengotori seleksi/gambar ulang terminal`,
    })
  }
  if (tabIndentLines >= 2 && spaceIndentLines >= 2) {
    issues.push({
      line: 1,
      type: "mixed_indent",
      severity: "low",
      message: `indentasi campuran tab (${tabIndentLines} baris) dan spasi (${spaceIndentLines} baris) — pilih satu gaya agar alignment rapi`,
    })
  }

  if (!plain.trim()) {
    issues.push({ line: 1, type: "empty_screen", severity: "high", message: "layar kosong — aplikasi belum menggambar apa pun dalam waktu tunggu" })
  }

  issues.sort((a, b) => a.line - b.line)
  return { issues, lines: lines.length, colors }
}

const ANSI16 = [
  "#000000", "#cd0000", "#00cd00", "#cdcd00", "#0000ee", "#cd00cd", "#00cdcd", "#e5e5e5",
  "#7f7f7f", "#ff0000", "#00ff00", "#ffff00", "#5c5cff", "#ff00ff", "#00ffff", "#ffffff",
]

function palette256(n: number): string {
  if (n < 16) return ANSI16[n]
  if (n >= 232) {
    const v = 8 + (n - 232) * 10
    return `rgb(${v},${v},${v})`
  }
  const idx = n - 16
  const levels = [0, 95, 135, 175, 215, 255]
  const r = levels[Math.floor(idx / 36)]
  const g = levels[Math.floor((idx % 36) / 6)]
  const b = levels[idx % 6]
  return `rgb(${r},${g},${b})`
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

/**
 * Render teks layar (boleh berisi ANSI warna) menjadi dokumen HTML
 * terminal gelap — bisa ditulis ke file lalu di-preview/screenshot
 * builder untuk menilai tampilan TUI secara visual.
 */
export function renderTuiHtml(text: string, opts: { title?: string } = {}): string {
  interface StyleState {
    fg?: string
    bg?: string
    bold: boolean
    dim: boolean
    italic: boolean
    underline: boolean
  }
  const state: StyleState = { bold: false, dim: false, italic: false, underline: false }
  const styleOf = (s: StyleState): string => {
    const parts: string[] = []
    if (s.fg) parts.push(`color:${s.fg}`)
    if (s.bg) parts.push(`background:${s.bg}`)
    if (s.bold) parts.push("font-weight:700")
    if (s.dim) parts.push("opacity:.65")
    if (s.italic) parts.push("font-style:italic")
    if (s.underline) parts.push("text-decoration:underline")
    return parts.join(";")
  }

  let body = ""
  let openStyle: string | null = null
  const emit = (chunk: string) => {
    if (!chunk) return
    const style = styleOf(state)
    if (style !== openStyle) {
      if (openStyle) body += "</span>"
      openStyle = style || null
      if (openStyle) body += `<span style="${openStyle}">`
    }
    body += escapeHtml(chunk)
  }

  const applySgr = (codes: number[]) => {
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i]
      if (c === 0) {
        state.fg = undefined
        state.bg = undefined
        state.bold = state.dim = state.italic = state.underline = false
      } else if (c === 1) state.bold = true
      else if (c === 2) state.dim = true
      else if (c === 3) state.italic = true
      else if (c === 4) state.underline = true
      else if (c === 22) {
        state.bold = false
        state.dim = false
      } else if (c === 23) state.italic = false
      else if (c === 24) state.underline = false
      else if (c === 39) state.fg = undefined
      else if (c === 49) state.bg = undefined
      else if (c >= 30 && c <= 37) state.fg = ANSI16[c - 30]
      else if (c >= 90 && c <= 97) state.fg = ANSI16[c - 90 + 8]
      else if (c >= 40 && c <= 47) state.bg = ANSI16[c - 40]
      else if (c >= 100 && c <= 107) state.bg = ANSI16[c - 100 + 8]
      else if ((c === 38 || c === 48) && codes[i + 1] === 5 && codes[i + 2] !== undefined) {
        if (c === 38) state.fg = palette256(codes[i + 2])
        else state.bg = palette256(codes[i + 2])
        i += 2
      } else if ((c === 38 || c === 48) && codes[i + 1] === 2 && codes[i + 2] !== undefined) {
        const rgb = `rgb(${codes[i + 2]},${codes[i + 3] ?? 0},${codes[i + 4] ?? 0})`
        if (c === 38) state.fg = rgb
        else state.bg = rgb
        i += 4
      }
    }
  }

  const tokenRe = /\u001b\[([0-9;]*)m|\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(text)) !== null) {
    emit(text.slice(last, m.index))
    if (m[1] !== undefined) applySgr((m[1] || "0").split(";").filter(Boolean).map(Number))
    last = tokenRe.lastIndex
  }
  emit(text.slice(last))
  if (openStyle) body += "</span>"

  const title = escapeHtml(opts.title?.trim() || "TUI")
  return [
    "<!doctype html>",
    '<html lang="id"><head><meta charset="utf-8">',
    `<title>${title}</title>`,
    "<style>",
    "body{margin:0;background:#0d1117;display:flex;justify-content:center;padding:24px}",
    "pre{margin:0;background:#0d1117;color:#e5e5e5;font:14px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre}",
    "</style></head><body>",
    `<pre>${body}</pre>`,
    "</body></html>",
    "",
  ].join("\n")
}

async function tmux(args: string[], cwd: string, signal?: AbortSignal) {
  const binary = findTmux()
  if (!binary) return { code: null as number | null, output: "", timedOut: false, aborted: false, spawnError: "tmux tidak ditemukan di PATH" }
  return runCommand({ root: cwd, program: binary, args, timeoutMs: 30000, signal, maxOutputChars: 1_000_000 })
}

export async function startTuiSession(opts: {
  root: string
  command: string[]
  cols: number
  rows: number
  signal?: AbortSignal
}): Promise<{ ok: true; session: string } | { ok: false; error: string }> {
  if (!findTmux()) {
    return { ok: false, error: "tmux tidak ditemukan di PATH — install tmux dulu (di Termux: pkg install tmux; di Debian/Ubuntu: apt install tmux)" }
  }
  const session = `builder-tui-${process.pid}-${crypto.randomBytes(6).toString("hex")}`
  const args = [
    "new-session",
    "-d",
    "-s",
    session,
    "-x",
    String(opts.cols),
    "-y",
    String(opts.rows),
    "-c",
    opts.root,
    "-e",
    "TERM=xterm-256color",
    "--",
    ...opts.command,
  ]
  const r = await tmux(args, opts.root, opts.signal)
  if (r.spawnError) return { ok: false, error: `gagal menjalankan tmux: ${r.spawnError}` }
  if (r.code !== 0) {
    const tail = r.output.trim().split("\n").filter(Boolean).slice(-2).join(" | ").slice(0, 300)
    return { ok: false, error: `tmux new-session gagal (exit ${r.code})${tail ? ` — ${tail}` : ""}` }
  }
  return { ok: true, session }
}

export async function captureTuiSession(
  session: string,
  root: string,
  signal?: AbortSignal,
  color = false,
): Promise<{ ok: true; screen: string } | { ok: false; error: string }> {
  // -e menyertakan escape sequence warna/style di hasil capture.
  const args = color ? ["capture-pane", "-t", session, "-p", "-e", "-J"] : ["capture-pane", "-t", session, "-p", "-J"]
  const r = await tmux(args, root, signal)
  if (r.spawnError) return { ok: false, error: `gagal menjalankan tmux: ${r.spawnError}` }
  if (r.aborted) return { ok: false, error: "dibatalkan" }
  if (r.code !== 0) {
    return { ok: false, error: `sesi tmux ${session} tidak ada lagi (proses TUI mungkin sudah berakhir)` }
  }
  return { ok: true, screen: r.output.replace(/\n+$/, "") }
}

/**
 * Poll capture sampai layarnya tidak kosong — atau, bila `previous`
 * diberikan, sampai layarnya berubah dari snapshot itu.
 */
export async function waitForScreen(
  session: string,
  root: string,
  waitMs: number,
  signal?: AbortSignal,
  previous?: string,
  color = false,
): Promise<{ screen: string; error?: string }> {
  const deadline = Date.now() + waitMs
  let screen = ""
  let lastScreen = ""
  for (;;) {
    const cap = await captureTuiSession(session, root, signal, color)
    // Capture gagal (pane sudah mati) BUKAN layar kosong — teruskan
    // sebagai error supaya pemanggil tidak melaporkan sukses palsu.
    if (!cap.ok) return { screen, error: cap.error }
    screen = cap.screen
    const changed = previous !== undefined ? screen !== previous : screen.trim().length > 0
    // Tunggu satu poll stabil: layar tidak-kosong pertama sering baru
    // banner awal proses (mis. "npm notice run start") sebelum aplikasi
    // benar-benar menggambar menunya.
    if (changed && screen === lastScreen) return { screen }
    lastScreen = screen
    if (Date.now() >= deadline) return { screen }
    await sleep(200)
  }
}

export async function sendTuiKeys(session: string, keys: string[], root: string, signal?: AbortSignal): Promise<boolean> {
  const r = await tmux(["send-keys", "-t", session, "--", ...keys], root, signal)
  return r.code === 0 && !r.spawnError
}

export async function killTuiSession(session: string, root: string): Promise<void> {
  if (!findTmux()) return
  await tmux(["kill-session", "-t", session], root)
}
