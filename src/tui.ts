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

/** Lebar tampilan kasar: combining mark 0, CJK/emoji lebar 2, sisanya 1 (per code point). */
export function displayWidth(line: string): number {
  let width = 0
  for (const ch of line) {
    const cp = ch.codePointAt(0) ?? 0
    if ((cp >= 0x0300 && cp <= 0x036f) || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) continue
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x2fffd)
    width += wide ? 2 : 1
  }
  return width
}

export function auditTuiText(text: string, cols: number): { issues: TuiAuditIssue[]; lines: number } {
  const lines = text.split("\n")
  const issues: TuiAuditIssue[] = []
  let fullWidthCount = 0
  let fullWidthFirstLine = 0

  lines.forEach((line, idx) => {
    const lineNo = idx + 1
    if (line.includes("\uFFFD")) {
      issues.push({ line: lineNo, type: "garbled", severity: "medium", message: "mengandung karakter pengganti U+FFFD (encoding rusak)" })
    }
    // sisa control char selain tab setelah capture plain (ESC dll.)
    if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(line)) {
      issues.push({ line: lineNo, type: "control_chars", severity: "low", message: "mengandung karakter kontrol tersisa" })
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
    } else if (w === cols && line.trim()) {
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

  if (!text.trim()) {
    issues.push({ line: 1, type: "empty_screen", severity: "high", message: "layar kosong — aplikasi belum menggambar apa pun dalam waktu tunggu" })
  }

  issues.sort((a, b) => a.line - b.line)
  return { issues, lines: lines.length }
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
  const session = `builder-tui-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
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
): Promise<{ ok: true; screen: string } | { ok: false; error: string }> {
  const r = await tmux(["capture-pane", "-t", session, "-p", "-J"], root, signal)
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
): Promise<{ screen: string }> {
  const deadline = Date.now() + waitMs
  let screen = ""
  for (;;) {
    const cap = await captureTuiSession(session, root, signal)
    if (!cap.ok) return { screen }
    screen = cap.screen
    const changed = previous !== undefined ? screen !== previous : screen.trim().length > 0
    if (changed || Date.now() >= deadline) return { screen }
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
