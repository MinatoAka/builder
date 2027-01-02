import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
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
const widthCache = new Map<string, number>()

export function displayWidth(line: string): number {
  const cached = widthCache.get(line)
  if (cached !== undefined) return cached
  const width = displayWidthUncached(line)
  if (widthCache.size >= 1024) widthCache.clear()
  widthCache.set(line, width)
  return width
}

function displayWidthUncached(line: string): number {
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
  const re = /\u001b\[([0-9;:]*)m/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const parts = (m[1] || "0").split(";")
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]
      if (!part) continue
      if (part.includes(":")) {
        // Bentuk titik-dua: 4:3 underline, 38:5:n / 38:2::r:g:b warna.
        const seg = part.split(":")
        const cm = Number(seg[0])
        if (cm === 4 && seg[1] !== undefined && seg[1] !== "0") underline = true
        else if (cm === 38 || cm === 48) {
          const set = cm === 38 ? fg : bg
          if (seg[1] === "5" && seg[2] !== undefined) set.add(`256:${seg[2]}`)
          else if (seg[1] === "2") {
            set.add(`rgb:${seg.slice(-3).join(",")}`)
            truecolor = true
          }
        }
        continue
      }
      const c = Number(part)
      // Statistik menghitung warna yang PERNAH dipakai layar — kode
      // reset/default tidak mengurangi hitungan.
      if (c === 1) bold = true
      else if (c === 2) dim = true
      else if (c === 3) italic = true
      else if (c === 4) underline = true
      else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) fg.add(`s${c}`)
      else if ((c >= 40 && c <= 47) || (c >= 100 && c <= 107)) bg.add(`s${c}`)
      else if ((c === 38 || c === 48) && Number(parts[i + 1]) === 5 && parts[i + 2] !== undefined) {
        ;(c === 38 ? fg : bg).add(`256:${parts[i + 2]}`)
        i += 2
      } else if ((c === 38 || c === 48) && Number(parts[i + 1]) === 2 && parts[i + 2] !== undefined) {
        ;(c === 38 ? fg : bg).add(`rgb:${parts[i + 2]},${parts[i + 3] ?? 0},${parts[i + 4] ?? 0}`)
        truecolor = true
        i += 4
      }
    }
  }
  return { fg_colors: fg.size, bg_colors: bg.size, truecolor, bold, dim, italic, underline }
}

export interface RgbColor {
  r: number
  g: number
  b: number
}

/** Parse "#rgb", "#rrggbb", atau "rgb(r, g, b)" menjadi komponen RGB. */
export function parseHexColor(input: string): RgbColor {
  const s = input.trim()
  const hex = s.match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/)
  if (hex) {
    const h = hex[1]
    if (h.length === 3) {
      return {
        r: parseInt(h[0] + h[0], 16),
        g: parseInt(h[1] + h[1], 16),
        b: parseInt(h[2] + h[2], 16),
      }
    }
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) }
  }
  const rgb = s.match(/^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i)
  if (rgb) {
    const [r, g, b] = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
    if (r <= 255 && g <= 255 && b <= 255) return { r, g, b }
  }
  throw new Error(`warna tidak valid: ${input} (pakai format #rrggbb atau rgb(r,g,b))`)
}

/** Tema gradasi siap pakai: array stop hex dari warna awal ke akhir. */
export const GRADIENT_PRESETS: Record<string, string[]> = {
  sunset: ["#ff9966", "#ff5e62"],
  ocean: ["#00c9ff", "#0072ff"],
  aurora: ["#00ffa3", "#03a5fc", "#a100ff"],
  forest: ["#11998e", "#38ef7d"],
  ember: ["#f59e0b", "#ef4444", "#7c2d12"],
  mono: ["#f8fafc", "#64748b"],
}

function gradientStops(opts: GradientOptions): RgbColor[] {
  let raw: string[] | undefined
  if (opts.preset) {
    raw = GRADIENT_PRESETS[opts.preset.trim().toLowerCase()]
    if (!raw) {
      throw new Error(
        `preset gradasi tidak dikenal: ${opts.preset} (pilihan: ${Object.keys(GRADIENT_PRESETS).join(", ")})`,
      )
    }
  } else if (opts.stops && opts.stops.length >= 2) {
    raw = opts.stops
  } else if (opts.from && opts.to) {
    raw = [opts.from, opts.to]
  }
  if (!raw || raw.length < 2) {
    throw new Error("gradasi butuh minimal dua warna: preset, stops, atau from+to")
  }
  return raw.map(parseHexColor)
}

function colorAtStops(stops: RgbColor[], t: number): RgbColor {
  if (stops.length === 1) return stops[0]
  const clamped = Math.min(1, Math.max(0, t))
  const pos = clamped * (stops.length - 1)
  const idx = Math.min(stops.length - 2, Math.floor(pos))
  const frac = pos - idx
  const a = stops[idx]
  const b = stops[idx + 1]
  return {
    r: Math.round(a.r + (b.r - a.r) * frac),
    g: Math.round(a.g + (b.g - a.g) * frac),
    b: Math.round(a.b + (b.b - a.b) * frac),
  }
}

/** Kuantisasi RGB ke indeks palet 256 terdekat (16 warna dasar + kubus 6x6x6 + grayscale). */
export function quantize256(c: RgbColor): number {
  let best = 0
  let bestDist = Infinity
  const consider = (idx: number, p: RgbColor) => {
    const d = (c.r - p.r) ** 2 + (c.g - p.g) ** 2 + (c.b - p.b) ** 2
    if (d < bestDist) {
      bestDist = d
      best = idx
    }
  }
  ANSI16.forEach((hex, i) => consider(i, parseHexColor(hex)))
  const levels = [0, 95, 135, 175, 215, 255]
  for (let r = 0; r < 6; r++)
    for (let g = 0; g < 6; g++)
      for (let b = 0; b < 6; b++) consider(16 + r * 36 + g * 6 + b, { r: levels[r], g: levels[g], b: levels[b] })
  for (let i = 0; i < 24; i++) {
    const v = 8 + i * 10
    consider(232 + i, { r: v, g: v, b: v })
  }
  return best
}

export interface GradientOptions {
  from?: string
  to?: string
  stops?: string[]
  preset?: string
  direction?: "horizontal" | "vertical" | "diagonal"
  mode?: "truecolor" | "256"
  background?: boolean
}

function graphemesOf(text: string): string[] {
  const Segmenter = (Intl as any).Segmenter as any
  if (typeof Segmenter === "function") {
    try {
      return [...new Segmenter(undefined, { granularity: "grapheme" }).segment(text)].map((s: any) => String(s.segment))
    } catch {}
  }
  return [...text]
}

/**
 * Bungkus teks polos dengan escape ANSI gradasi per grapheme.
 * Warna diinterpolasi antar-stop (preset/stops/from+to); arah
 * horizontal per baris, vertikal antar baris, diagonal gabungan.
 * Spasi/tab dibiarkan tanpa escape. Reset SGR di akhir tiap baris.
 */
export function gradientText(text: string, opts: GradientOptions = {}): string {
  const stops = gradientStops(opts)
  const direction = opts.direction ?? "horizontal"
  const mode = opts.mode ?? "truecolor"
  const bgCode = opts.background ? 48 : 38
  const escapeFor = (c: RgbColor): string =>
    mode === "256" ? `\u001b[${bgCode};5;${quantize256(c)}m` : `\u001b[${bgCode};2;${c.r};${c.g};${c.b}m`

  const lines = stripAnsi(text).split("\n")
  return lines
    .map((line, li) => {
      const segs = graphemesOf(line)
      const y = lines.length > 1 ? li / (lines.length - 1) : 0
      let out = ""
      let usedEscape = false
      segs.forEach((seg, gi) => {
        if (/^\s+$/.test(seg)) {
          out += seg
          return
        }
        const x = segs.length > 1 ? gi / (segs.length - 1) : 0
        const t = direction === "vertical" ? y : direction === "diagonal" ? (x + y) / 2 : x
        out += escapeFor(colorAtStops(stops, t)) + seg
        usedEscape = true
      })
      return usedEscape ? `${out}\u001b[0m` : out
    })
    .join("\n")
}

/**
 * Hasilkan snippet Go mandiri (package tuigradient, hanya stdlib)
 * yang menerapkan gradasi yang sama di dalam aplikasi Go — supaya
 * proyek TUI Go (mis. bubbletea/lipgloss) bisa menempel helper ini
 * sebagai folder internal/tuigradient/ dan memanggil Text/PresetText
 * tanpa dependensi eksternal. Interpolasi Go bekerja per rune.
 */
export function gradientGoSnippet(): string {
  const presetLines = Object.entries(GRADIENT_PRESETS)
    .map(([name, stops]) => `\t"${name}": {${stops.map((s) => `"${s}"`).join(", ")}},`)
    .join("\n")
  return [
    "// Package tuigradient: teks bergradasi warna ANSI untuk TUI Go.",
    "// Hasil generasi tool builder_tui_gradient — tempel sebagai satu",
    "// folder (mis. internal/tuigradient/gradient.go), lalu panggil",
    "// tuigradient.Text(teks, tuigradient.Options{Preset: \"sunset\"}).",
    "package tuigradient",
    "",
    'import ("fmt"; "strconv"; "strings")',
    "",
    "const (",
    '\tHorizontal = "horizontal"',
    '\tVertical   = "vertical"',
    '\tDiagonal   = "diagonal"',
    ")",
    "",
    "type Options struct {",
    "\tStops     []string // berhenti eksplisit, mis. []string{\"#ff0000\", \"#0000ff\"}",
    "\tPreset    string   // nama preset di bawah, mis. \"sunset\"",
    "\tFrom, To  string   // dua warna ujung bila tidak memakai preset/stops",
    "\tDirection string   // Horizontal (default), Vertical, Diagonal",
    "\tMode256   bool     // true: kode 256-color; false: truecolor RGB",
    "\tBackground bool    // true: warnai background, bukan foreground",
    "}",
    "",
    "var Presets = map[string][]string{",
    presetLines,
    "}",
    "",
    "func parseHex(s string) ([3]int, error) {",
    "\ts = strings.TrimSpace(s)",
    "\th := strings.TrimPrefix(s, \"#\")",
    "\tif len(h) == 3 {",
    "\t\th = string([]byte{h[0], h[0], h[1], h[1], h[2], h[2]})",
    "\t}",
    "\tif len(h) != 6 {",
    "\t\treturn [3]int{}, fmt.Errorf(\"warna tidak valid: %s (pakai format #rrggbb)\", s)",
    "\t}",
    "\tvar c [3]int",
    "\tfor i := 0; i < 3; i++ {",
    "\t\tv, err := strconv.ParseInt(h[i*2:i*2+2], 16, 32)",
    "\t\tif err != nil {",
    "\t\t\treturn [3]int{}, fmt.Errorf(\"warna tidak valid: %s\", s)",
    "\t\t}",
    "\t\tc[i] = int(v)",
    "\t}",
    "\treturn c, nil",
    "}",
    "",
    "func resolveStops(o Options) ([][3]int, error) {",
    "\tvar raw []string",
    "\tswitch {",
    "\tcase o.Preset != \"\":",
    "\t\tp, ok := Presets[o.Preset]",
    "\t\tif !ok {",
    "\t\t\treturn nil, fmt.Errorf(\"preset gradasi tidak dikenal: %s\", o.Preset)",
    "\t\t}",
    "\t\traw = p",
    "\tcase len(o.Stops) >= 2:",
    "\t\traw = o.Stops",
    "\tcase o.From != \"\" && o.To != \"\":",
    "\t\traw = []string{o.From, o.To}",
    "\tdefault:",
    "\t\treturn nil, fmt.Errorf(\"gradasi butuh minimal dua warna\")",
    "\t}",
    "\tstops := make([][3]int, len(raw))",
    "\tfor i, s := range raw {",
    "\t\tc, err := parseHex(s)",
    "\t\tif err != nil {",
    "\t\t\treturn nil, err",
    "\t\t}",
    "\t\tstops[i] = c",
    "\t}",
    "\treturn stops, nil",
    "}",
    "",
    "func colorAt(stops [][3]int, t float64) [3]int {",
    "\tif t < 0 { t = 0 }",
    "\tif t > 1 { t = 1 }",
    "\tpos := t * float64(len(stops)-1)",
    "\tidx := int(pos)",
    "\tif idx > len(stops)-2 { idx = len(stops) - 2 }",
    "\tfrac := pos - float64(idx)",
    "\ta, b := stops[idx], stops[idx+1]",
    "\treturn [3]int{",
    "\t\tint(float64(a[0]) + (float64(b[0])-float64(a[0]))*frac),",
    "\t\tint(float64(a[1]) + (float64(b[1])-float64(a[1]))*frac),",
    "\t\tint(float64(a[2]) + (float64(b[2])-float64(a[2]))*frac),",
    "\t}",
    "}",
    "",
    "var palette256 [][3]int",
    "var palette16hex = []string{",
    '\t"#000000", "#cd0000", "#00cd00", "#cdcd00", "#0000ee", "#cd00cd", "#00cdcd", "#e5e5e5",',
    '\t"#7f7f7f", "#ff0000", "#00ff00", "#ffff00", "#5c5cff", "#ff00ff", "#00ffff", "#ffffff"}',
    "",
    "func init() {",
    "\tfor _, h := range palette16hex { c, _ := parseHex(h); palette256 = append(palette256, c) }",
    "\tlevels := []int{0, 95, 135, 175, 215, 255}",
    "\tfor _, r := range levels { for _, g := range levels { for _, b := range levels { palette256 = append(palette256, [3]int{r, g, b}) } } }",
    "\tfor i := 0; i < 24; i++ { v := 8 + i*10; palette256 = append(palette256, [3]int{v, v, v}) }",
    "}",
    "",
    "func quantize256(c [3]int) int {",
    "\tbest, bestDist := 0, 1<<62",
    "\tfor i, p := range palette256 {",
    "\t\td := (c[0]-p[0])*(c[0]-p[0]) + (c[1]-p[1])*(c[1]-p[1]) + (c[2]-p[2])*(c[2]-p[2])",
    "\t\tif d < bestDist { best, bestDist = i, d }",
    "\t}",
    "\treturn best",
    "}",
    "",
    "// Text membungkus teks dengan escape ANSI gradasi per rune.",
    "// Warna tidak valid menghasilkan teks asli apa adanya.",
    "func Text(text string, o Options) string {",
    "\tstops, err := resolveStops(o)",
    "\tif err != nil { return text }",
    "\tdir := o.Direction",
    "\tif dir == \"\" { dir = Horizontal }",
    "\tcode := 38",
    "\tif o.Background { code = 48 }",
    "\tescape := func(c [3]int) string {",
    "\t\tif o.Mode256 { return fmt.Sprintf(\"\\x1b[%d;5;%dm\", code, quantize256(c)) }",
    "\t\treturn fmt.Sprintf(\"\\x1b[%d;2;%d;%d;%dm\", code, c[0], c[1], c[2])",
    "\t}",
    "\tlines := strings.Split(text, \"\\n\")",
    "\tfor li, line := range lines {",
    "\t\trunes := []rune(line)",
    "\t\ty := 0.0",
    "\t\tif len(lines) > 1 { y = float64(li) / float64(len(lines)-1) }",
    "\t\tvar b strings.Builder",
    "\t\tused := false",
    "\t\tfor gi, r := range runes {",
    "\t\t\tif r == ' ' || r == '\\t' { b.WriteRune(r); continue }",
    "\t\t\tx := 0.0",
    "\t\t\tif len(runes) > 1 { x = float64(gi) / float64(len(runes)-1) }",
    "\t\t\tt := x",
    "\t\t\tswitch dir { case Vertical: t = y; case Diagonal: t = (x + y) / 2 }",
    "\t\t\tb.WriteString(escape(colorAt(stops, t)))",
    "\t\t\tb.WriteRune(r)",
    "\t\t\tused = true",
    "\t\t}",
    "\t\tif used { b.WriteString(\"\\x1b[0m\") }",
    "\t\tlines[li] = b.String()",
    "\t}",
    "\treturn strings.Join(lines, \"\\n\")",
    "}",
    "",
    "// Gradient adalah jalan pintas dua warna.",
    "func Gradient(text, from, to string) string {",
    "\treturn Text(text, Options{From: from, To: to})",
    "}",
    "",
    "// PresetText mewarnai teks dengan preset bernama.",
    "func PresetText(text, preset string) string {",
    "\treturn Text(text, Options{Preset: preset})",
    "}",
    "",
  ].join("\n")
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
    underlineStyle: string
    reverse: boolean
    strike: boolean
  }
  const state: StyleState = { bold: false, dim: false, italic: false, underline: false, underlineStyle: "1", reverse: false, strike: false }
  // Warna default terminal halaman render (samakan dengan <pre> di bawah).
  const DEFAULT_FG = "#e5e5e5"
  const DEFAULT_BG = "#0d1117"
  const styleOf = (s: StyleState): string => {
    const parts: string[] = []
    const fgEff = s.reverse ? (s.bg ?? DEFAULT_BG) : s.fg
    const bgEff = s.reverse ? (s.fg ?? DEFAULT_FG) : s.bg
    if (fgEff) parts.push(`color:${fgEff}`)
    if (bgEff) parts.push(`background:${bgEff}`)
    if (s.bold) parts.push("font-weight:700")
    if (s.dim) parts.push("opacity:.65")
    if (s.italic) parts.push("font-style:italic")
    const decorations: string[] = []
    if (s.underline) {
      const word = { "2": "double", "3": "wavy", "4": "dotted", "5": "dashed" }[s.underlineStyle]
      decorations.push(word ? `underline ${word}` : "underline")
    }
    if (s.strike) decorations.push("line-through")
    if (decorations.length) parts.push(`text-decoration:${decorations.join(" ")}`)
    return parts.join(";")
  }

  let body = ""
  let openStyle: string | null = null
  let currentLink: string | null = null
  let openLink: string | null = null
  const escapeAttr = (s: string): string => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;")
  const emit = (chunk: string) => {
    if (!chunk) return
    if (currentLink !== openLink) {
      if (openStyle) {
        body += "</span>"
        openStyle = null
      }
      if (openLink) body += "</a>"
      openLink = currentLink
      if (openLink) body += `<a href="${escapeAttr(openLink)}">`
    }
    const style = styleOf(state)
    if (style !== openStyle) {
      if (openStyle) body += "</span>"
      openStyle = style || null
      if (openStyle) body += `<span style="${openStyle}">`
    }
    body += escapeHtml(chunk)
  }

  const applySgr = (rawParts: string[]) => {
    for (let i = 0; i < rawParts.length; i++) {
      const part = rawParts[i]
      if (part.includes(":")) {
        // Bentuk titik-dua modern (mis. 4:3 curly underline,
        // 38:2::r:g:b truecolor): tangani per segmen, jangan sampai
        // Number("4:3")=NaN menelan kode berikutnya.
        const seg = part.split(":")
        const cm = Number(seg[0])
        if (cm === 4) {
          state.underline = seg[1] !== undefined && seg[1] !== "0"
          state.underlineStyle = seg[1] ?? "1"
        } else if ((cm === 38 || cm === 48) && seg[1] === "5" && seg[2] !== undefined) {
          if (cm === 38) state.fg = palette256(Number(seg[2]))
          else state.bg = palette256(Number(seg[2]))
        } else if ((cm === 38 || cm === 48) && seg[1] === "2") {
          const rgbSegs = seg.slice(-3).map(Number)
          const rgb = `rgb(${rgbSegs[0] ?? 0},${rgbSegs[1] ?? 0},${rgbSegs[2] ?? 0})`
          if (cm === 38) state.fg = rgb
          else state.bg = rgb
        }
        continue
      }
      const c = Number(part)
      const next = (): number => Number(rawParts[i + 1])
      if (c === 0) {
        state.fg = undefined
        state.bg = undefined
        state.bold = state.dim = state.italic = state.underline = false
        state.underlineStyle = "1"
        state.reverse = false
        state.strike = false
      } else if (c === 1) state.bold = true
      else if (c === 2) state.dim = true
      else if (c === 3) state.italic = true
      else if (c === 4) {
        state.underline = true
        state.underlineStyle = "1"
      } else if (c === 7) state.reverse = true
      else if (c === 9) state.strike = true
      else if (c === 22) {
        state.bold = false
        state.dim = false
      } else if (c === 23) state.italic = false
      else if (c === 24) state.underline = false
      else if (c === 27) state.reverse = false
      else if (c === 29) state.strike = false
      else if (c === 39) state.fg = undefined
      else if (c === 49) state.bg = undefined
      else if (c >= 30 && c <= 37) state.fg = ANSI16[c - 30]
      else if (c >= 90 && c <= 97) state.fg = ANSI16[c - 90 + 8]
      else if (c >= 40 && c <= 47) state.bg = ANSI16[c - 40]
      else if (c >= 100 && c <= 107) state.bg = ANSI16[c - 100 + 8]
      else if ((c === 38 || c === 48) && next() === 5 && rawParts[i + 2] !== undefined) {
        if (c === 38) state.fg = palette256(Number(rawParts[i + 2]))
        else state.bg = palette256(Number(rawParts[i + 2]))
        i += 2
      } else if ((c === 38 || c === 48) && next() === 2 && rawParts[i + 2] !== undefined) {
        const rgb = `rgb(${Number(rawParts[i + 2])},${Number(rawParts[i + 3]) || 0},${Number(rawParts[i + 4]) || 0})`
        if (c === 38) state.fg = rgb
        else state.bg = rgb
        i += 4
      }
    }
  }

  const tokenRe = /\u001b\[([0-9;:]*)m|(\u001b\]8;[^\u0007\u001b]*(?:\u0007|\u001b\\))|\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(text)) !== null) {
    emit(text.slice(last, m.index))
    if (m[2] !== undefined) {
      // OSC 8 hyperlink: ESC]8;<params>;<URI> (BEL/ST). URI kosong =
      // penutup. Hanya skema aman yang dirender sebagai tautan.
      const content = m[2].replace(/^\u001b\]8;/, "").replace(/(?:\u0007|\u001b\\)$/, "")
      const sep = content.indexOf(";")
      const uri = sep >= 0 ? content.slice(sep + 1) : ""
      currentLink = /^(https?:\/\/|mailto:|file:\/\/)/i.test(uri) ? uri : null
    } else if (m[1] !== undefined) {
      applySgr(m[1] === "" ? ["0"] : m[1].split(";"))
    }
    last = tokenRe.lastIndex
  }
  emit(text.slice(last))
  if (openStyle) body += "</span>"
  if (openLink) body += "</a>"

  const title = escapeHtml(opts.title?.trim() || "TUI")
  return [
    "<!doctype html>",
    '<html lang="id"><head><meta charset="utf-8">',
    `<title>${title}</title>`,
    "<style>",
    "body{margin:0;background:#0d1117;display:flex;justify-content:center;padding:24px}",
    "a{color:inherit;text-decoration:inherit}",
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

// Idle TTL sesi TUI yang disimpan: sesi yang dibuat lewat startTuiSession
// dicatat masa hidupnya dan diperpanjang oleh aktivitas (capture/keys/
// mouse/resize). Sweep oportunistik di awal operasi TUI membunuh sesi
// yang lewat TTL agar sesi yatim tidak menumpuk di server yang lama
// hidup. BUILDER_TUI_IDLE_TTL_MS: milidetik (0 = nonaktif, default 30 mnt).
const tuiSessionRegistry = new Map<string, { expiresAt: number; root: string }>()
let tuiSweepTimer: ReturnType<typeof setTimeout> | undefined

function tuiIdleTtlMs(): number {
  const raw = Number(process.env.BUILDER_TUI_IDLE_TTL_MS)
  if (Number.isFinite(raw) && raw >= 0) return Math.min(24 * 60 * 60 * 1000, Math.round(raw))
  return 30 * 60 * 1000
}

function scheduleTuiSweep(): void {
  if (tuiSweepTimer) return
  tuiSweepTimer = setTimeout(() => {
    tuiSweepTimer = undefined
    void sweepExpiredTuiSessions()
  }, 30000)
  ;(tuiSweepTimer as any)?.unref?.()
}

function touchTuiSession(session: string, root: string): void {
  const ttl = tuiIdleTtlMs()
  if (ttl <= 0) {
    tuiSessionRegistry.delete(session)
    return
  }
  tuiSessionRegistry.set(session, { expiresAt: Date.now() + ttl, root })
  scheduleTuiSweep()
}

/** Bunuh sesi yang masa hidupnya habis; kembalikan jumlah yang dibunuh. */
export async function sweepExpiredTuiSessions(): Promise<number> {
  const now = Date.now()
  let killed = 0
  for (const [session, entry] of [...tuiSessionRegistry.entries()]) {
    if (entry.expiresAt > now) continue
    // Entri hanya dilupakan killTuiSession setelah kematian terverifikasi;
    // kegagalan mempertahankan entri untuk sweep berikutnya.
    if (await killTuiSession(session, entry.root)) killed++
  }
  if (tuiSessionRegistry.size) scheduleTuiSweep()
  return killed
}

export async function startTuiSession(opts: {
  root: string
  command: string[]
  cols: number
  rows: number
  env?: Record<string, string>
  signal?: AbortSignal
}): Promise<{ ok: true; session: string } | { ok: false; error: string }> {
  await sweepExpiredTuiSessions()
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
    ...(opts.env ? Object.entries(opts.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]) : []),
    "--",
    ...opts.command,
  ]
  const r = await tmux(args, opts.root, opts.signal)
  if (r.spawnError) return { ok: false, error: `gagal menjalankan tmux: ${r.spawnError}` }
  if (r.code !== 0) {
    const tail = r.output.trim().split("\n").filter(Boolean).slice(-2).join(" | ").slice(0, 300)
    return { ok: false, error: `tmux new-session gagal (exit ${r.code})${tail ? ` — ${tail}` : ""}` }
  }
  touchTuiSession(session, opts.root)
  return { ok: true, session }
}

export async function captureTuiSession(
  session: string,
  root: string,
  signal?: AbortSignal,
  color = false,
  opts?: { scrollbackLines?: number },
): Promise<{ ok: true; screen: string } | { ok: false; error: string }> {
  await sweepExpiredTuiSessions()
  // -e menyertakan escape sequence warna/style di hasil capture.
  // scrollbackLines>0 menyertakan riwayat di atas pane terlihat (-S -N):
  // output TUI panjang yang sudah ter-scroll tidak hilang dari capture.
  const scrollback = opts?.scrollbackLines && Number.isFinite(opts.scrollbackLines) ? Math.min(10000, Math.max(0, Math.round(opts.scrollbackLines))) : 0
  const args = [
    "capture-pane",
    "-t",
    session,
    "-p",
    ...(color ? ["-e"] : []),
    "-J",
    ...(scrollback > 0 ? ["-S", `-${scrollback}`] : []),
  ]
  const r = await tmux(args, root, signal)
  if (r.spawnError) return { ok: false, error: `gagal menjalankan tmux: ${r.spawnError}` }
  if (r.aborted) return { ok: false, error: "dibatalkan" }
  if (r.code !== 0) {
    return { ok: false, error: `sesi tmux ${session} tidak ada lagi (proses TUI mungkin sudah berakhir)` }
  }
  touchTuiSession(session, root)
  return { ok: true, screen: r.output.replace(/\n+$/, "") }
}

/**
 * Poll capture sampai layarnya tidak kosong — atau, bila `previous`
 * diberikan, sampai layarnya berubah dari snapshot itu. Bila
 * `waitPattern` diberikan, poll berhenti begitu pola (regex; pola
 * tidak valid diperlakukan sebagai substring literal) teks polos
 * layar cocok; timeout tetap mengembalikan layar terakhir dengan
 * `conditionMet: false`, bukan error.
 */
export async function waitForScreen(
  session: string,
  root: string,
  waitMs: number,
  signal?: AbortSignal,
  previous?: string,
  color = false,
  waitPattern?: string,
  opts?: { pollMs?: number; adaptive?: boolean; maxPollMs?: number },
): Promise<{ screen: string; error?: string; conditionMet?: boolean }> {
  const deadline = Date.now() + waitMs
  // Polling adaptif (opt-in): mulai rapat, mundur dua kali lipat tiap
  // poll yang layarnya tidak berubah sampai batas atas — meniru
  // renderer event-driven yang idle saat tidak ada perubahan, tanpa
  // mengubah perilaku default (tetap 200ms) bagi pemanggil lama.
  const basePoll = Number.isFinite(opts?.pollMs) ? Math.min(2000, Math.max(10, Math.round(opts!.pollMs!))) : 200
  const rawMaxPoll = opts?.maxPollMs
  const maxPoll = opts?.adaptive
    ? Math.max(basePoll, Number.isFinite(rawMaxPoll) ? Math.min(5000, Math.round(rawMaxPoll as number)) : 1000)
    : basePoll
  let step = basePoll
  const adaptStep = (unchanged: boolean) => {
    step = unchanged ? Math.min(maxPoll, step * 2) : basePoll
  }
  let patternRe: RegExp | undefined
  if (waitPattern) {
    try {
      patternRe = new RegExp(waitPattern)
    } catch {
      patternRe = undefined
    }
  }
  const matchesPattern = (plain: string): boolean =>
    waitPattern ? (patternRe ? patternRe.test(plain) : plain.includes(waitPattern)) : false
  let screen = ""
  let lastScreen = ""
  for (;;) {
    const cap = await captureTuiSession(session, root, signal, color)
    // Capture gagal (pane sudah mati) BUKAN layar kosong — teruskan
    // sebagai error supaya pemanggil tidak melaporkan sukses palsu.
    if (!cap.ok) return { screen, error: cap.error }
    screen = cap.screen
    if (waitPattern) {
      if (matchesPattern(stripAnsi(screen))) return { screen, conditionMet: true }
      if (Date.now() >= deadline) return { screen, conditionMet: false }
      adaptStep(screen === lastScreen)
      lastScreen = screen
      await sleep(step)
      continue
    }
    const changed = previous !== undefined ? screen !== previous : screen.trim().length > 0
    // Tunggu satu poll stabil: layar tidak-kosong pertama sering baru
    // banner awal proses (mis. "npm notice run start") sebelum aplikasi
    // benar-benar menggambar menunya.
    if (changed && screen === lastScreen) return { screen }
    adaptStep(screen === lastScreen)
    lastScreen = screen
    if (Date.now() >= deadline) return { screen }
    await sleep(step)
  }
}

/** Jeda default antar-key pada sendTuiKeys (ms). Dinaikkan 50→100
 *  setelah term.ui V terbukti menggabung byte satu read() menjadi
 *  satu event di CI smoke v-tui (sleep 0.5s antar send-keys mentah
 *  yang menyembuhkan di sana). */
export const TUI_KEY_DEFAULT_DELAY_MS = 100

export async function sendTuiKeys(
  session: string,
  keys: string[],
  root: string,
  signal?: AbortSignal,
  delaysMs?: number[],
): Promise<boolean> {
  await sweepExpiredTuiSessions()
  // Kirim SATU key per panggilan tmux, dengan jeda antar-key.
  // Satu panggilan dengan beberapa key membuat tmux menulis semuanya
  // sekaligus ("jjj"), dan framework TUI seperti Bubble Tea membaca
  // itu sebagai satu event KeyMsg "jjj" — tidak cocok dengan case
  // key tunggal "j", jadi aksi tidak jalan. Event terpisah meniru
  // ketukan manusia di terminal asli. `delaysMs[i]` adalah jeda
  // SETELAH key ke-i (default 100ms; aplikasi dengan pembacaan input
  // lambat bisa menggabung byte dalam satu read() menjadi satu event
  // — term.ui V terbukti begitu di CI smoke v-tui, sleep 0.5s antar
  // send-keys mentah yang menyembuhkannya; pemanggil yang butuh
  // urutan ketat bisa menaikkan intervalMs per key ke 300-500).
  for (let i = 0; i < keys.length; i++) {
    const r = await tmux(["send-keys", "-t", session, "--", keys[i]], root, signal)
    if (r.code !== 0 || r.spawnError) return false
    if (i < keys.length - 1) {
      const d = delaysMs?.[i] ?? TUI_KEY_DEFAULT_DELAY_MS
      await sleep(Math.min(2000, Math.max(0, d)))
    }
  }
  touchTuiSession(session, root)
  return true
}

/**
 * Tempel teks sebagai bracketed paste (ESC[200~ … ESC[201~ bila
 * aplikasi mengaktifkannya, mis. OpenTUI/editor modern) lewat
 * tmux load-buffer + paste-buffer -p. Ini jalur kirim teks panjang
 * yang benar untuk TUI modern — mengetiknya per karakter dengan
 * jeda akan terbaca sebagai urutan keystroke lambat oleh app.
 * Teks dibatasi 100.000 char; buffer dan file temp selalu dibersihkan.
 */
export async function pasteTuiText(
  session: string,
  text: string,
  root: string,
  signal?: AbortSignal,
): Promise<boolean> {
  await sweepExpiredTuiSessions()
  if (!text || text.length > 100_000) return false
  const name = `builder-paste-${crypto.randomBytes(6).toString("hex")}`
  const tmpFile = path.join(os.tmpdir(), `${name}.txt`)
  try {
    fs.writeFileSync(tmpFile, text, "utf8")
    const loaded = await tmux(["load-buffer", "-b", name, tmpFile], root, signal)
    if (loaded.code !== 0 || loaded.spawnError) return false
    const pasted = await tmux(["paste-buffer", "-p", "-b", name, "-t", session], root, signal)
    if (pasted.code !== 0 || pasted.spawnError) return false
    touchTuiSession(session, root)
    return true
  } finally {
    await tmux(["delete-buffer", "-b", name], root).catch(() => undefined)
    try {
      fs.unlinkSync(tmpFile)
    } catch {}
  }
}

export type TuiMouseAction = "wheel_up" | "wheel_down" | "click" | "move" | "drag"

export type TuiMouseButton = "left" | "middle" | "right"

/** Jumlah sequence SGR 1006 per panggilan tmux saat mengirim mouse. */
export const TUI_MOUSE_CHUNK = 10

/**
 * Susun sequence SGR 1006 untuk satu aksi mouse; diekspor agar bisa
 * ditest tanpa tmux. Wheel memakai tombol 64/65 (tanpa release),
 * `move` memakai 35 (motion tanpa tombol), klik memakai press
 * (`...M`) lalu release (`...m`) dengan tombol sesuai `button`
 * (left=0, middle=1, right=2). `count` mengulang press/motion.
 * `drag` menekan tombol di dari (`fromX`/`fromY`, default sama
 * dengan x/y) lalu mengirim motion bertombol interpolasi menuju
 * (x, y) dan release di tujuan — bentuk yang dibaca TUI modern
 * (OpenTUI dsb.) sebagai seleksi teks/seret.
 */
export function buildMouseSequences(
  action: TuiMouseAction,
  opts: { x?: number; y?: number; count?: number; button?: TuiMouseButton; fromX?: number; fromY?: number } = {},
): string[] {
  const clampCoord = (v: number | undefined, dflt: number): number => Math.min(500, Math.max(1, Math.round(v ?? dflt) || dflt))
  const x = clampCoord(opts.x, 1)
  const y = clampCoord(opts.y, 1)
  const count = Math.min(50, Math.max(1, Math.round(opts.count ?? 1) || 1))
  const clickButton = opts.button === "middle" ? 1 : opts.button === "right" ? 2 : 0
  const seqs: string[] = []
  if (action === "drag") {
    const fx = clampCoord(opts.fromX, x)
    const fy = clampCoord(opts.fromY, y)
    const steps = Math.min(100, Math.max(1, Math.round(Math.max(Math.abs(x - fx), Math.abs(y - fy)) || 1)))
    for (let r = 0; r < count; r++) {
      seqs.push(`\u001b[<${clickButton};${fx};${fy}M`)
      for (let s = 1; s <= steps; s++) {
        const mx = Math.round(fx + ((x - fx) * s) / steps)
        const my = Math.round(fy + ((y - fy) * s) / steps)
        seqs.push(`\u001b[<${32 + clickButton};${mx};${my}M`)
      }
      seqs.push(`\u001b[<${clickButton};${x};${y}m`)
    }
    return seqs
  }
  const button = action === "wheel_up" ? 64 : action === "wheel_down" ? 65 : action === "move" ? 35 : clickButton
  for (let i = 0; i < count; i++) seqs.push(`\u001b[<${button};${x};${y}M`)
  if (action === "click") seqs.push(`\u001b[<${button};${x};${y}m`)
  return seqs
}

/**
 * Suntikkan event mouse sebagai sequence SGR 1006 mentah via
 * `send-keys -H` (byte hex). tmux send-keys reguler tidak mengenal
 * token mouse; sequence inilah yang dibaca framework TUI (mis.
 * Bubble Tea) sebagai MouseMsg asli. Sequence dikirim per-chunk
 * ({@link TUI_MOUSE_CHUNK} sequence per panggilan tmux, jeda 50ms
 * antar-chunk): jauh lebih murah daripada satu spawn per sequence,
 * sementara urutan tetap dan jeda antar-chunk memberi aplikasi
 * waktu memproses per batch seperti ketukan wheel manusia.
 */
export async function sendTuiMouse(
  session: string,
  action: TuiMouseAction,
  opts: { x?: number; y?: number; count?: number; button?: TuiMouseButton; fromX?: number; fromY?: number },
  root: string,
  signal?: AbortSignal,
): Promise<boolean> {
  await sweepExpiredTuiSessions()
  const seqs = buildMouseSequences(action, opts)
  for (let i = 0; i < seqs.length; i += TUI_MOUSE_CHUNK) {
    const hex = seqs
      .slice(i, i + TUI_MOUSE_CHUNK)
      .flatMap((s) => [...Buffer.from(s, "utf8")].map((b) => b.toString(16).padStart(2, "0")))
    const r = await tmux(["send-keys", "-H", "-t", session, ...hex], root, signal)
    if (r.code !== 0 || r.spawnError) return false
    if (i + TUI_MOUSE_CHUNK < seqs.length) await sleep(50)
  }
  touchTuiSession(session, root)
  return true
}

/**
 * Bunuh sesi lalu verifikasi ia benar-benar mati sebelum entri registry
 * dilupakan (pola settled-state: jangan anggap sukses tanpa bukti).
 * Mengembalikan true bila sesi terbukti tidak ada lagi. Bila kill gagal
 * dan sesi masih hidup, entri registry dipertahankan agar sweep TTL
 * berikutnya mencoba lagi — sesi yatim tidak dilupakan diam-diam.
 * Idempoten: membunuh sesi yang sudah mati juga mengembalikan true.
 */
export async function killTuiSession(session: string, root: string): Promise<boolean> {
  if (!findTmux()) {
    // Tanpa tmux tidak ada sesi yang bisa hidup; lupakan entri registry.
    tuiSessionRegistry.delete(session)
    return true
  }
  const r = await tmux(["kill-session", "-t", session], root)
  if (r.code === 0 && !r.spawnError) {
    tuiSessionRegistry.delete(session)
    return true
  }
  // Kill gagal: sesi mungkin sudah mati di antara waktu — verifikasi.
  const check = await tmux(["has-session", "-t", session], root)
  const gone = check.code !== null && check.code !== 0
  if (gone) tuiSessionRegistry.delete(session)
  return gone
}

/** Apakah sesi tmux masih ada (pane hidup)? Tanpa efek samping selain
 *  sweep TTL yang memang berjalan di awal operasi TUI lain. */
export async function hasTuiSession(session: string, root: string): Promise<boolean> {
  if (!findTmux()) return false
  const r = await tmux(["has-session", "-t", session], root)
  return r.code === 0 && !r.spawnError
}

/** Ubah ukuran window sesi berjalan (aplikasi menerima SIGWINCH). */
export async function resizeTuiSession(
  session: string,
  cols: number,
  rows: number,
  root: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const opt = await tmux(["set-option", "-t", session, "window-size", "manual"], root, signal)
  if (opt.code !== 0 || opt.spawnError) return false
  const r = await tmux(["resize-window", "-t", session, "-x", String(cols), "-y", String(rows)], root, signal)
  const ok = r.code === 0 && !r.spawnError
  if (ok) touchTuiSession(session, root)
  return ok
}

// --- Audit kontras + colorblind palet tema ----------------------------------

export function relativeLuminance(c: RgbColor): number {
  const lin = (v: number): number => {
    const s = v / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b)
}

/** Rasio kontras WCAG antara dua warna hex/rgb() (1..21). */
export function contrastRatioHex(a: string, b: string): number {
  const la = relativeLuminance(parseHexColor(a))
  const lb = relativeLuminance(parseHexColor(b))
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la]
  return (hi + 0.05) / (lo + 0.05)
}

export type ColorblindKind = "protanopia" | "deuteranopia"

const COLORBLIND_MATRICES: Record<ColorblindKind, number[][]> = {
  // Machado et al. (2009), severitas penuh.
  protanopia: [
    [0.567, 0.433, 0],
    [0.558, 0.442, 0],
    [0, 0.242, 0.758],
  ],
  deuteranopia: [
    [0.625, 0.375, 0],
    [0.7, 0.3, 0],
    [0, 0.3, 0.7],
  ],
}

/** Simulasi persepsi warna untuk protanopia/deuteranopia. */
export function simulateColorblind(c: RgbColor, kind: ColorblindKind): RgbColor {
  const m = COLORBLIND_MATRICES[kind]
  const clamp255 = (v: number): number => Math.min(255, Math.max(0, Math.round(v)))
  return {
    r: clamp255(m[0][0] * c.r + m[0][1] * c.g + m[0][2] * c.b),
    g: clamp255(m[1][0] * c.r + m[1][1] * c.g + m[1][2] * c.b),
    b: clamp255(m[2][0] * c.r + m[2][1] * c.g + m[2][2] * c.b),
  }
}

export type ThemeVerdict = "pass" | "warn" | "fail"

export interface TuiThemePairAudit {
  role: string
  against: string
  ratio: number
  verdict: ThemeVerdict
  endpoints?: number[]
}

export interface TuiThemeColorblindPair {
  pair: string
  distance: number
  verdict: ThemeVerdict
}

export interface TuiThemeAuditResult {
  theme: string
  background: string
  assumption?: string
  pairs: TuiThemePairAudit[]
  colorblind: Record<ColorblindKind, { pairs: TuiThemeColorblindPair[]; verdict: ThemeVerdict }>
  verdict: ThemeVerdict
}

const THEME_BG_ROLES = ["text", "accent", "muted", "up", "down", "warn"] as const
const verdictOf = (ratio: number): ThemeVerdict => (ratio >= 4.5 ? "pass" : ratio >= 3 ? "warn" : "fail")
const worstOf = (verdicts: ThemeVerdict[]): ThemeVerdict =>
  verdicts.includes("fail") ? "fail" : verdicts.includes("warn") ? "warn" : "pass"
const hexOf = (c: RgbColor): string =>
  `#${[c.r, c.g, c.b].map((v) => v.toString(16).padStart(2, "0")).join("")}`

/**
 * Audit satu palet tema TUI: rasio kontras WCAG tiap role semantik
 * terhadap background-nya (status_hint terhadap status_bg bila ada),
 * warna gradien dinilai dari ujung terburuknya, plus keterbedaan
 * pasangan Up/Down/Warn di bawah simulasi protanopia/deuteranopia.
 * Palette: Record role -> hex string atau array hex (gradien).
 * Threshold dinyatakan eksplisit: pass >= 4.5, warn >= 3.0.
 */
export function auditTuiTheme(
  themeName: string,
  palette: Record<string, string | string[] | undefined>,
  opts: { defaultBackground?: string } = {},
): TuiThemeAuditResult {
  const get = (role: string): string[] | undefined => {
    const v = palette[role]
    if (typeof v === "string" && v.trim()) return [v.trim()]
    if (Array.isArray(v) && v.length && v.every((x) => typeof x === "string" && x.trim())) return v.map((x) => x.trim())
    return undefined
  }
  const bgRaw = get("background")
  const bgColors = (bgRaw ?? [opts.defaultBackground?.trim() || "#000000"]).map((s) => parseHexColor(s))
  const assumption = bgRaw
    ? undefined
    : `background tidak dinyatakan tema; memakai asumsi ${opts.defaultBackground?.trim() || "#000000"}`

  const pairs: TuiThemePairAudit[] = []
  const ratioAgainst = (fgList: string[], bgList: RgbColor[]): { ratio: number; endpoints?: number[] } => {
    const ratios: number[] = []
    for (const fg of fgList) {
      const fgc = parseHexColor(fg)
      for (const bgc of bgList) {
        const lf = relativeLuminance(fgc)
        const lb = relativeLuminance(bgc)
        const [hi, lo] = lf >= lb ? [lf, lb] : [lb, lf]
        ratios.push((hi + 0.05) / (lo + 0.05))
      }
    }
    const min = Math.min(...ratios)
    return fgList.length > 1 || bgList.length > 1 ? { ratio: min, endpoints: ratios } : { ratio: min }
  }
  for (const role of THEME_BG_ROLES) {
    const fg = get(role)
    if (!fg) continue
    const r = ratioAgainst(fg, bgColors)
    pairs.push({
      role,
      against: "background",
      ratio: Math.round(r.ratio * 100) / 100,
      verdict: verdictOf(r.ratio),
      ...(r.endpoints ? { endpoints: r.endpoints.map((x) => Math.round(x * 100) / 100) } : {}),
    })
  }
  const hint = get("status_hint")
  if (hint) {
    const statusBg = get("status_bg") ?? bgRaw ?? [opts.defaultBackground?.trim() || "#000000"]
    const r = ratioAgainst(hint, statusBg.map((s) => parseHexColor(s)))
    pairs.push({
      role: "status_hint",
      against: palette.status_bg ? "status_bg" : "background",
      ratio: Math.round(r.ratio * 100) / 100,
      verdict: verdictOf(r.ratio),
      ...(r.endpoints ? { endpoints: r.endpoints.map((x) => Math.round(x * 100) / 100) } : {}),
    })
  }

  const midpoint = (role: string): RgbColor | undefined => {
    const list = get(role)
    if (!list) return undefined
    const colors = list.map(parseHexColor)
    return colorAtStops(colors, 0.5)
  }
  const colorblind = {} as TuiThemeAuditResult["colorblind"]
  for (const kind of ["protanopia", "deuteranopia"] as ColorblindKind[]) {
    const cbPairs: TuiThemeColorblindPair[] = []
    const semantic = (["up", "down", "warn"] as const)
      .map((role) => ({ role, c: midpoint(role) }))
      .filter((x): x is { role: "up" | "down" | "warn"; c: RgbColor } => x.c !== undefined)
    for (let i = 0; i < semantic.length; i++) {
      for (let j = i + 1; j < semantic.length; j++) {
        const a = simulateColorblind(semantic[i].c, kind)
        const b = simulateColorblind(semantic[j].c, kind)
        const dist = Math.sqrt((a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2) / Math.sqrt(3 * 255 * 255)
        cbPairs.push({
          pair: `${semantic[i].role}_vs_${semantic[j].role}`,
          distance: Math.round(dist * 1000) / 1000,
          verdict: dist >= 0.18 ? "pass" : dist >= 0.1 ? "warn" : "fail",
        })
      }
    }
    colorblind[kind] = { pairs: cbPairs, verdict: cbPairs.length ? worstOf(cbPairs.map((p) => p.verdict)) : "pass" }
  }

  return {
    theme: themeName,
    background: hexOf(bgColors[0]),
    ...(assumption ? { assumption } : {}),
    pairs,
    colorblind,
    verdict: worstOf([
      ...pairs.map((p) => p.verdict),
      colorblind.protanopia.verdict,
      colorblind.deuteranopia.verdict,
    ]),
  }
}

// --- preset bahasa untuk TUI Studio -------------------------------------------
// Deteksi murni dari file penanda proyek (tanpa mengeksekusi apa pun).
// capture tmux di atasnya tidak peduli bahasanya — Go/Rust/Python/TS
// semuanya menghasilkan ANSI yang sama untuk diaudit. Preset hanya
// MENYARANKAN command jalan; pemanggil selalu bisa override eksplisit.
// Bahasa yang umum saja: go, rust, python, typescript, node, v.

export type TuiPresetLang = "go" | "rust" | "python" | "typescript" | "node" | "v"

export interface TuiPreset {
  lang: TuiPresetLang
  command: string[]
  source: string
}

const TUI_LANG_ALIASES: Record<string, TuiPresetLang> = {
  go: "go",
  golang: "go",
  rust: "rust",
  rs: "rust",
  python: "python",
  py: "python",
  typescript: "typescript",
  ts: "typescript",
  node: "node",
  nodejs: "node",
  js: "node",
  v: "v",
  vlang: "v",
}

function detectPackageManagerLocal(rootAbs: string): string {
  if (fs.existsSync(path.join(rootAbs, "bun.lockb")) || fs.existsSync(path.join(rootAbs, "bun.lock"))) return "bun"
  if (fs.existsSync(path.join(rootAbs, "pnpm-lock.yaml"))) return "pnpm"
  if (fs.existsSync(path.join(rootAbs, "yarn.lock"))) return "yarn"
  return "npm"
}

export function detectTuiPreset(
  rootAbs: string,
  requested?: string,
): { preset?: TuiPreset; candidates: string[]; error?: string } {
  const candidates: string[] = []
  const exists = (rel: string) => fs.existsSync(path.join(rootAbs, rel))
  const readJson = (rel: string): any => {
    try {
      return JSON.parse(fs.readFileSync(path.join(rootAbs, rel), "utf8"))
    } catch {
      return undefined
    }
  }

  const goPreset = (): TuiPreset | undefined => {
    if (!exists("go.mod")) return undefined
    candidates.push("go.mod")
    let pkgArg = "."
    let source = "go.mod"
    try {
      const mains = fs
        .readdirSync(path.join(rootAbs, "cmd"), { withFileTypes: true })
        .filter((e) => e.isDirectory() && exists(path.join("cmd", e.name, "main.go")))
        .map((e) => e.name)
      if (mains.length === 1) {
        pkgArg = `./cmd/${mains[0]}`
        source = `cmd/${mains[0]}/main.go`
      }
    } catch {}
    return { lang: "go", command: ["go", "run", pkgArg], source }
  }

  const rustPreset = (): TuiPreset | undefined => {
    if (!exists("Cargo.toml")) return undefined
    candidates.push("Cargo.toml")
    return { lang: "rust", command: ["cargo", "run"], source: "Cargo.toml" }
  }

  const pythonPreset = (): TuiPreset | undefined => {
    if (exists("main.py")) {
      candidates.push("main.py")
      return { lang: "python", command: ["python3", "main.py"], source: "main.py" }
    }
    if (exists("app.py")) {
      candidates.push("app.py")
      return { lang: "python", command: ["python3", "app.py"], source: "app.py" }
    }
    if (exists("pyproject.toml")) {
      candidates.push("pyproject.toml")
      try {
        const text = fs.readFileSync(path.join(rootAbs, "pyproject.toml"), "utf8")
        const m = text.match(/\[project\.scripts\][^\[]*?^([A-Za-z0-9_-]+)\s*=/m)
        if (m) {
          return {
            lang: "python",
            command: ["python3", "-m", m[1].replace(/-/g, "_")],
            source: `pyproject.toml [project.scripts] ${m[1]}`,
          }
        }
      } catch {}
    }
    return undefined
  }

  const jsPreset = (wantTs: boolean): TuiPreset | undefined => {
    const pkg = readJson("package.json")
    if (!pkg || typeof pkg !== "object") return undefined
    candidates.push("package.json")
    const isTs = exists("tsconfig.json") || (typeof pkg.main === "string" && /\.tsx?$/.test(pkg.main))
    if (wantTs && !isTs) return undefined
    if (!wantTs && isTs) return undefined
    const pm = detectPackageManagerLocal(rootAbs)
    const scripts = (pkg as any).scripts && typeof pkg.scripts === "object" ? (pkg.scripts as Record<string, unknown>) : {}
    const script = ["tui", "start", "dev"].find((s) => typeof scripts[s] === "string" && String(scripts[s]).trim())
    if (script) {
      return {
        lang: isTs ? "typescript" : "node",
        command: [pm, "run", script],
        source: `package.json scripts.${script}`,
      }
    }
    const main = typeof pkg.main === "string" && pkg.main.trim() ? pkg.main.trim() : ""
    if (main && exists(main)) {
      if (isTs) {
        return { lang: "typescript", command: pm === "bun" ? ["bun", "run", main] : ["npx", "tsx", main], source: `package.json main (${main})` }
      }
      return { lang: "node", command: ["node", main], source: `package.json main (${main})` }
    }
    if (!isTs && exists("index.js")) {
      return { lang: "node", command: ["node", "index.js"], source: "index.js" }
    }
    return undefined
  }

  const vPreset = (): TuiPreset | undefined => {
    if (!exists("v.mod")) return undefined
    candidates.push("v.mod")
    return { lang: "v", command: ["v", "run", "."], source: "v.mod" }
  }

  const builders: Record<TuiPresetLang, () => TuiPreset | undefined> = {
    go: goPreset,
    rust: rustPreset,
    python: pythonPreset,
    typescript: () => jsPreset(true),
    node: () => jsPreset(false),
    v: vPreset,
  }
  const order: TuiPresetLang[] = ["go", "rust", "python", "typescript", "node", "v"]

  const req = (requested ?? "auto").trim().toLowerCase()
  if (req && req !== "auto") {
    const lang = TUI_LANG_ALIASES[req]
    if (!lang) {
      return { candidates, error: `lang tidak dikenal: ${requested} (pilihan: ${order.join(", ")}, auto)` }
    }
    const preset = builders[lang]()
    if (!preset) {
      return {
        candidates,
        error: `preset ${lang} tidak terdeteksi di direktori ini (penanda yang dicari tidak ada) — beri command eksplisit`,
      }
    }
    return { preset, candidates }
  }
  for (const lang of order) {
    const preset = builders[lang]()
    if (preset) return { preset, candidates }
  }
  return {
    candidates,
    error: "tidak ada preset bahasa TUI terdeteksi (go.mod/Cargo.toml/main.py|app.py|pyproject.toml/package.json) — beri command eksplisit",
  }
}

// --- deteksi slop TUI (layar + sumber) ---------------------------------------
// Padanan TUI dari audit_slop web: layar yang semuanya border, semua
// gradien, dan emoji sebagai ikon adalah tanda template generik.
// Severity rendah — daftar periksa, bukan vonis selera.

export interface TuiSlopIssue {
  type: string
  severity: "low" | "medium"
  message: string
}

export function tuiSlopMetrics(screenAnsi: string): {
  issues: TuiSlopIssue[]
  metrics: { lines: number; border_lines: number; emoji_count: number; fg_colors: number; truecolor: boolean }
} {
  const plain = stripAnsi(screenAnsi)
  const lines = plain.split("\n").filter((l) => l.trim())
  const borderLines = lines.filter((l) => /^\s*[│├└┌║]/.test(l)).length
  const emojiCount = (plain.match(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu) ?? []).length
  const colors = ansiColorStats(screenAnsi)
  const issues: TuiSlopIssue[] = []
  if (lines.length >= 5 && borderLines / lines.length >= 0.6) {
    issues.push({ type: "border_heavy", severity: "low", message: `${borderLines}/${lines.length} baris adalah border kotak — semua diborder membuat layar terasa template; pertimbangkan hierarki tanpa kotak untuk konten utama` })
  }
  if (emojiCount >= 3) {
    issues.push({ type: "emoji_heavy", severity: "low", message: `${emojiCount} emoji tampil di layar — pertimbangkan ikon bergambar yang konsisten sebagai pengganti emoji dekoratif` })
  }
  if (colors.truecolor && colors.fg_colors >= 16) {
    issues.push({ type: "gradient_heavy", severity: "low", message: `${colors.fg_colors} warna truecolor berbeda dipakai layar — gradien di mana-mana adalah tanda visual AI generik; batasi pada satu aksen yang disengaja` })
  }
  return { issues, metrics: { lines: lines.length, border_lines: borderLines, emoji_count: emojiCount, fg_colors: colors.fg_colors, truecolor: colors.truecolor } }
}

export interface TuiSourceSlopIssue {
  file: string
  line: number
  type: string
  severity: "low" | "medium"
  message: string
}

const TUI_SOURCE_SKIP = new Set(["node_modules", ".git", "dist", "target", "build", "__pycache__"])
const TUI_SOURCE_EXTS = new Set([".go", ".rs", ".py", ".ts", ".tsx", ".js", ".jsx", ".v"])

export function scanTuiSourceSlop(rootAbs: string): { issues: TuiSourceSlopIssue[]; truncated: boolean } {
  const issues: TuiSourceSlopIssue[] = []
  let truncated = false
  let scanned = 0
  const stack: Array<{ abs: string; rel: string; depth: number }> = [{ abs: rootAbs, rel: "", depth: 0 }]
  while (stack.length) {
    const { abs, rel, depth } = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name
      const childAbs = path.join(abs, e.name)
      if (e.isDirectory()) {
        if (depth < 4 && !TUI_SOURCE_SKIP.has(e.name)) stack.push({ abs: childAbs, rel: childRel, depth: depth + 1 })
        continue
      }
      if (!e.isFile() || !TUI_SOURCE_EXTS.has(path.extname(e.name).toLowerCase())) continue
      if (scanned >= 200) {
        truncated = true
        break
      }
      scanned++
      let text: string
      try {
        const st = fs.statSync(childAbs)
        if (st.size > 256_000) continue
        text = fs.readFileSync(childAbs, "utf8")
      } catch {
        continue
      }
      if (!text.trim()) continue
      const lines = text.split("\n")
      let gradientCount = 0
      let gradientFirst = 0
      let boxCount = 0
      let boxFirst = 0
      let emojiCount = 0
      let emojiFirst = 0
      lines.forEach((lineText, idx) => {
        const ln = idx + 1
        if (/gradient/i.test(lineText)) {
          gradientCount++
          if (!gradientFirst) gradientFirst = ln
        }
        if (/[┌┐└┘├┤┬┴┼│─]/.test(lineText)) {
          boxCount++
          if (!boxFirst) boxFirst = ln
        }
        const em = lineText.match(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu)
        if (em) {
          if (!emojiFirst) emojiFirst = ln
          emojiCount += em.length
        }
      })
      const push = (line: number, type: string, message: string) => {
        if (issues.length >= 50) {
          truncated = true
          return
        }
        issues.push({ file: childRel, line, type, severity: "low", message })
      }
      if (gradientCount >= 3) push(gradientFirst, "gradient_heavy", `gradasi dipakai di ${gradientCount} baris file ini — pertimbangkan satu aksen gradien yang disengaja, bukan di semua heading`)
      if (boxCount >= 5) push(boxFirst, "border_heavy", `${boxCount} baris berisi karakter border kotak — pertimbangkan hierarki tanpa kotak di mana-mana`)
      if (emojiCount >= 3) push(emojiFirst, "emoji_heavy", `${emojiCount} emoji dalam string sumber — pertimbangkan ikon bergambar yang konsisten`)
      if (truncated) break
    }
    if (truncated) break
  }
  return { issues, truncated }
}

/** Grammar status output TUI (glif + kata, state terpisah): dipakai sebagai
 * field `state_line` pada hasil capture/keys agar keadaan kosong, timeout
 * tunggu, dan berhenti terbaca sekilas tanpa menafsir ulang field mentah. */
export interface TuiStateInput {
  ok: boolean
  stopped?: boolean
  waitForGiven?: boolean
  conditionMet?: boolean
  screen: string
}

export function tuiStateLine(s: TuiStateInput): string {
  if (!s.ok) return "✗ error — lihat field error untuk penyebabnya"
  if (s.stopped) return "○ stopped — sesi sudah dimatikan; capture baru untuk memulai lagi"
  if (s.screen.trim() === "") return "△ empty — layar kosong; naikkan waitMs atau periksa command-nya"
  if (s.waitForGiven && s.conditionMet === false) return "△ timeout — kondisi tunggu belum terpenuhi; naikkan waitMs"
  return "● running — sesi hidup dan layar terisi"
}
