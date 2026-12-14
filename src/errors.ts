// Parser error dari teks mentah (log shell, output vite/tsc, stack trace)
// menjadi daftar rapi { file, line, message } — ini yang bikin
// builder_get_errors jauh lebih hemat token daripada log mentah.

export interface BuilderError {
  file: string
  line: number
  message: string
}

const ANSI = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\([0-9A-B])/g

export function cleanAnsi(text: string): string {
  return text.replace(ANSI, "").replace(/\r/g, "")
}

function normalizeFile(file: string, root?: string): string {
  let f = file.trim().replace(/^["']|["']$/g, "").replace(/\\/g, "/")
  if (root) {
    const r = root.replace(/\\/g, "/").replace(/\/$/, "")
    if (f.startsWith(r + "/")) f = f.slice(r.length + 1)
  }
  if (f.startsWith("./")) f = f.slice(2)
  return f
}

function looksLikePath(s: string): boolean {
  const t = s.trim().replace(/^["']|["']$/g, "")
  if (!t || t.includes("://") || t.includes("(")) return false
  const norm = t.replace(/\\/g, "/")
  if (norm.includes("/")) return true
  // tanpa slash: hanya nama file ber-ekstensi huruf (bukan token versi seperti "v1.2")
  return /^[\w.-]+$/.test(t) && /\.[A-Za-z][\w]{0,9}$/.test(t)
}

const NEGATED_ERROR =
  /(\b(0|no|none|zero)\s+(\w+\s+){0,2}(errors?|exceptions?|failed|failures?)\b|\berror count:\s*0\b|\bno exceptions\b)/i

function errorKey(e: BuilderError): string {
  return `${e.file}:${e.line}:${e.message}`
}

function compareErrors(a: BuilderError, b: BuilderError): number {
  return a.file.localeCompare(b.file) || a.line - b.line
}

const GENERIC_ERROR =
  /(SyntaxError|TypeError|ReferenceError|RangeError|EvalError|URIError|Error:|error TS\d+|\bERROR\b|BUILD FAILED|FAILURE:|What went wrong|Execution failed|failed to|panicked|exception|✗|FAIL\b|Internal server error)/i

/** Ubah teks log menjadi error terstruktur. Maks `limit` item, ter-dedupe. */
export function parseErrors(text: string, root?: string, limit = 50): BuilderError[] {
  if (!text) return []
  const found = new Map<string, BuilderError>()
  const push = (file: string, line: number, message: string) => {
    const cleanFile = normalizeFile(file, root)
    const messageClean = message.replace(/\s+/g, " ").trim().slice(0, 300)
    if (!messageClean) return
    const entry = { file: cleanFile, line, message: messageClean }
    if (!found.has(errorKey(entry))) found.set(errorKey(entry), entry)
  }

  let lastGenericMessage = ""
  for (const rawLine of cleanAnsi(text).split("\n")) {
    const line = rawLine.trim()
    if (!line) continue

    // Pola Kotlin (Gradle): e: file:///abs/path/Main.kt:12:34: pesan
    let m = line.match(/^e:\s+(?:file:\/\/)?(.+?):(\d+):(\d+):\s*(.*)$/)
    if (m && looksLikePath(m[1]) && Number(m[2]) > 0) {
      push(m[1], Number(m[2]), m[4] || "compile error")
      continue
    }

    // Pola analyzer Flutter/Dart: error • pesan • lib/main.dart:12:34
    m = line.match(/^error\s+•\s*(.+?)\s+•\s+(.+?):(\d+)(?::(\d+))?\s*$/)
    if (m && looksLikePath(m[2]) && Number(m[3]) > 0) {
      push(m[2], Number(m[3]), m[1])
      continue
    }

    // Pola tsc: src/a.ts(12,5): error TS2322: pesan
    m = line.match(/^(.+?)\((\d+),(\d+)\)\s*:\s*(?:error\s+TS\d+\s*:\s*)?(.*)$/)
    if (m && looksLikePath(m[1]) && Number(m[2]) > 0) {
      push(m[1], Number(m[2]), m[4] || "syntax error")
      continue
    }

    // Pola stack trace: at fn (path:line:col) — HARUS sebelum pola path:line:col,
    // kalau tidak kolomnya tertukar jadi pesan dan file-nya jadi "at foo (/p/a.js"
    m = line.match(/^at\s+.*\((.+?):(\d+):(\d+)\)\s*$/)
    if (m && looksLikePath(m[1])) {
      push(m[1], Number(m[2]), lastGenericMessage || "stack trace")
      continue
    }

    // Pola path:line:col: pesan (vite/esbuild/tsc/gcc)
    m = line.match(/^(.+?):(\d+)(?::(\d+))?(?:\s*:\s*|\s+-\s+)(.*)$/)
    if (m && looksLikePath(m[1]) && Number(m[2]) > 0 && !/^\d+$/.test(m[1])) {
      const msg = m[4].trim()
      // Lewati baris yang jelas bukan error (mis. URL atau "file.ts:12" tanpa pesan error)
      if (msg) {
        push(m[1], Number(m[2]), msg)
        continue
      }
    }

    // Baris error generik tanpa lokasi
    if (
      GENERIC_ERROR.test(line) &&
      !/^(✓|PASS|ok)\b/.test(line) &&
      !/\b0\s+errors?\b/i.test(line) &&
      !NEGATED_ERROR.test(line)
    ) {
      lastGenericMessage = line
      push("", 0, line)
    } else {
      // pesan generik basi tidak boleh menempel ke stack frame yang tidak berkaitan
      lastGenericMessage = ""
    }
  }

  return [...found.values()].sort(compareErrors).slice(0, Math.max(0, limit))
}

/** Penyimpanan error per sesi: dari validasi write_file, hook shell, dan probe vite. */
export class ErrorStore {
  private map = new Map<string, BuilderError>()
  private recentFiles: string[] = []

  add(errors: readonly BuilderError[], replaceFiles: readonly string[] = []): void {
    for (const f of replaceFiles) this.clearFile(f)
    for (const e of errors) {
      const key = errorKey(e)
      // delete dulu agar yang di-add ulang menjadi entri terbaru (tidak ter-eviction)
      this.map.delete(key)
      this.map.set(key, e)
    }
    if (this.map.size > 500) {
      // buang yang paling awal agar tidak tumbuh tak terbatas
      for (const k of [...this.map.keys()].slice(0, this.map.size - 500)) this.map.delete(k)
    }
  }

  clearFile(file: string): void {
    for (const [k, e] of this.map) if (e.file === file) this.map.delete(k)
  }

  markWritten(file: string): void {
    this.recentFiles = [...this.recentFiles.filter((f) => f !== file), file].slice(-20)
  }

  recent(): string[] {
    return [...this.recentFiles]
  }

  list(limit = 20): BuilderError[] {
    return [...this.map.values()].sort(compareErrors).slice(0, Math.max(0, limit))
  }
}
