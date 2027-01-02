import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { extractMainHtml, htmlToMarkdown } from "../src/webfetch.ts"
import { runInBrowser } from "../src/cdp.ts"
import { findBrowser } from "../src/screenshot.ts"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import plugin from "../src/index.ts"
import { aggregateBenchmarks, parseBenchmarkOutput, summarizeTimes } from "../src/build.ts"
import { ansiColorStats, auditTuiText, auditTuiTheme, captureTuiSession, contrastRatioHex, displayWidth, gradientGoSnippet, gradientText, killTuiSession, renderTuiHtml, startTuiSession, stripAnsi, waitForScreen } from "../src/tui.ts"

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "builder-test-"))
}

async function loadPlugin(root: string, options: Record<string, unknown> = {}) {
  const defs = new Map<string, any>()
  const commands = new Map<string, any>()
  let namespace: any
  const hooks: Record<string, any> = {}
  const storageData = new Map<string, unknown>()
  const ctx: any = {
    options,
    location: { directory: root, project: { canonical: root } },
    storage: {
      get: async (k: string) => storageData.get(k),
      set: async (k: string, v: unknown) => { storageData.set(k, v) },
    },
    session: {
      hook: async (name: string, cb: any) => { hooks[name] = cb; return { dispose: async () => {} } },
      prompt: async () => {},
    },
    command: {
      transform: async (cb: any) => {
        cb({ add: (def: any) => commands.set(def.name, def) })
        return { dispose: async () => {} }
      },
    },
    tool: {
      transform: async (cb: any) => {
        cb({
          namespace: (n: any) => { namespace = n },
          add: (tool: any) => {
            const effective = namespace ? `${namespace.name}_${tool.name}` : tool.name
            defs.set(effective, tool)
          },
        })
        return { dispose: async () => {} }
      },
      hook: async (name: string, cb: any) => { hooks[name] = cb; return { dispose: async () => {} } },
    },
  }
  const cleanup = await (plugin as any).setup(ctx)
  const call = async (name: string, input: any = {}) => {
    const def = defs.get(name)
    assert.ok(def, `tool ${name} terdaftar`)
    const res = await def.execute(input, { signal: undefined })
    const parsed = typeof res.content === "string" ? JSON.parse(res.content) : res.output
    return { res, parsed }
  }
  return { defs, commands, hooks, call, cleanup: typeof cleanup === "function" ? cleanup : () => {} }
}

// Suite lambat: tmux PTY sungguhan, go run, bench, dan matrix — pisah
// dari builder.test.ts agar npm test lokal cepat. CI menjalankan file
// ini lewat npm run test:slow (atau env BUILDER_TEST_SLOW=1).
const SLOW_ENABLED = process.env.BUILDER_TEST_SLOW === "1" || !!process.env.CI
const slow = SLOW_ENABLED ? describe : describe.skip
slow("builder TUI: audit murni + capture/keys via tmux", () => {
  test("displayWidth + auditTuiText: overflow, CJK lebar, garbled, layar kosong", () => {
    assert.equal(displayWidth("halo"), 4)
    assert.equal(displayWidth("你好"), 4)
    // Grapheme cluster: emoji ZWJ/modifier dihitung sekali, tab ke kelipatan 8.
    assert.equal(displayWidth("👨‍👩‍👧‍👦"), 2)
    assert.equal(displayWidth("👍🏽"), 2)
    assert.equal(displayWidth("a\tb"), 9)
    assert.equal(displayWidth("ab\tc"), 9)
    // Garis pemisah full-width bukan temuan full_width_lines.
    const sep = auditTuiText(["─".repeat(20), "═".repeat(20), "─".repeat(20)].join("\n"), 20)
    assert.ok(!sep.issues.some((i) => i.type === "full_width_lines"), JSON.stringify(sep.issues))
    // ANSI: strip untuk pengukuran, statistik warna terpisah.
    assert.equal(stripAnsi("\u001b[1;31mMerah\u001b[0m polos"), "Merah polos")
    const colored = "\u001b[1;31m" + "x".repeat(30) + "\u001b[0m"
    const coloredAudit = auditTuiText(colored, 40)
    assert.ok(!coloredAudit.issues.some((i) => i.type === "overflow"), JSON.stringify(coloredAudit.issues))
    assert.equal(coloredAudit.colors.fg_colors, 1)
    assert.equal(coloredAudit.colors.bold, true)
    const stats256 = ansiColorStats("\u001b[38;5;196mA\u001b[48;2;10;20;30mB\u001b[4mC")
    assert.equal(stats256.fg_colors, 1)
    assert.equal(stats256.bg_colors, 1)
    assert.equal(stats256.truecolor, true)
    assert.equal(stats256.underline, true)
    // Border kotak miring terdeteksi; sejajar tidak.
    const ragged = ["┌────┐", "│ a  │", "│ bb    │", "└────┘"].join("\n")
    assert.ok(auditTuiText(ragged, 40).issues.some((i) => i.type === "border_misalignment"))
    const aligned = ["┌────┐", "│ a  │", "│ b  │", "└────┘"].join("\n")
    assert.ok(!auditTuiText(aligned, 40).issues.some((i) => i.type === "border_misalignment"))
    // Trailing whitespace berulang terdeteksi.
    const trailing = ["satu  ", "dua \t", "tiga   "].join("\n")
    assert.ok(auditTuiText(trailing, 40).issues.some((i) => i.type === "trailing_whitespace"))
    const text = ["pendek", "x".repeat(50), "你".repeat(11), "ada \uFFFD rusak"].join("\n")
    const r = auditTuiText(text, 20)
    assert.ok(r.issues.some((i) => i.type === "overflow" && i.line === 2), JSON.stringify(r.issues))
    assert.ok(r.issues.some((i) => i.type === "overflow" && i.line === 3))
    assert.ok(r.issues.some((i) => i.type === "garbled" && i.line === 4))
    assert.ok(auditTuiText("   \n  ", 80).issues.some((i) => i.type === "empty_screen"))
  })

  test("renderTuiHtml: warna ANSI jadi span, HTML di-escape, truecolor didukung", () => {
    const html = renderTuiHtml("\u001b[1;31mMerah\u001b[0m <b>polos</b>\n\u001b[38;2;10;20;30mRGB\u001b[0m")
    assert.match(html, /color:#cd0000/)
    assert.match(html, /font-weight:700/)
    assert.match(html, /Merah/)
    assert.match(html, /&lt;b&gt;polos&lt;\/b&gt;/)
    assert.match(html, /color:rgb\(10,20,30\)/)
    assert.match(html, /RGB/)
  })

  test("gradientText: ujung pas dari from/to, tengah terinterpolasi, preset+256+mudik error", () => {
    const g = gradientText("AB", { from: "#ff0000", to: "#0000ff" })
    assert.ok(g.includes("\u001b[38;2;255;0;0mA"))
    assert.ok(g.includes("\u001b[38;2;0;0;255mB"))
    assert.ok(g.endsWith("\u001b[0m"))
    assert.equal(stripAnsi(g), "AB")
    const mid = gradientText("ABC", { from: "#000000", to: "#ffffff" })
    assert.ok(mid.includes("\u001b[38;2;128;128;128mB"), mid)
    // Spasi tidak membawa escape sendiri.
    const spaced = gradientText("A B", { preset: "ocean" })
    assert.ok(spaced.includes(" B") || spaced.includes("\u001b[0m"))
    // Vertical: baris kedua menerima warna ujung to.
    const vert = gradientText("ATAS\nBAWAH", { from: "#ff0000", to: "#0000ff", direction: "vertical" })
    assert.ok(vert.split("\n")[1].includes("\u001b[38;2;0;0;255mB"))
    // Mode 256 mengeluarkan 38;5.
    const q = gradientText("AB", { from: "#ff0000", to: "#0000ff", mode: "256" })
    assert.match(q, /\u001b\[38;5;\d+mA/)
    // Background memakai kode 48.
    assert.match(gradientText("A", { preset: "sunset", background: true }), /\u001b\[48;2;/)
    // Error jujur.
    assert.throws(() => gradientText("A", { from: "merah", to: "#000000" }), /tidak valid/)
    assert.throws(() => gradientText("A", { preset: "pelangi" }), /tidak dikenal/)
    assert.throws(() => gradientText("A", {}), /minimal dua warna/)
  })

  test("snippet Go gradasi: isi paket lengkap dan BENAR-BENAR jalan di go run (bila Go ada)", () => {
    const snippet = gradientGoSnippet()
    assert.match(snippet, /package tuigradient/)
    assert.match(snippet, /func Text\(/)
    assert.match(snippet, /"sunset":/)
    assert.match(snippet, /func PresetText\(/)
    let goOk = false
    try {
      execFileSync("go", ["version"], { stdio: "pipe" })
      goOk = true
    } catch {}
    if (!goOk) return
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "tuigradient"), { recursive: true })
    fs.writeFileSync(path.join(root, "go.mod"), "module example.com/gradecheck\n\ngo 1.22\n")
    fs.writeFileSync(path.join(root, "tuigradient/gradient.go"), snippet)
    fs.writeFileSync(
      path.join(root, "main.go"),
      [
        "package main",
        "",
        'import ("fmt"; "os"; "example.com/gradecheck/tuigradient")',
        "",
        "func main() {",
        '\tfmt.Fprint(os.Stdout, tuigradient.Gradient("AB", "#ff0000", "#0000ff"))',
        "}",
        "",
      ].join("\n"),
    )
    const out = execFileSync("go", ["run", "."], { cwd: root, encoding: "utf8" })
    assert.ok(out.includes("\x1b[38;2;255;0;0mA"), JSON.stringify(out))
    assert.ok(out.includes("\x1b[38;2;0;0;255mB"), JSON.stringify(out))
  })

  test("builder_tui_render dari teks ANSI; sesi asing ditolak", async () => {
    const { call } = await loadPlugin(tempRoot())
    const { parsed } = await call("builder_tui_render", { screen: "\u001b[32mHijau aman\u001b[0m" })
    assert.equal(parsed.ok, true, JSON.stringify(parsed))
    assert.match(parsed.html, /Hijau aman/)
    assert.match(parsed.html, /color:#00cd00/)
    const bad = await call("builder_tui_render", { session: "bukan-sesi-kita" })
    const badParsed = bad.parsed
    assert.equal(badParsed.ok, false)
  })

  test("builder_tui_gradient: ansi+html+stats; language go menyertakan snippet_go", async () => {
    const { call } = await loadPlugin(tempRoot())
    const { parsed } = await call("builder_tui_gradient", { text: "HALO", preset: "sunset" })
    assert.equal(parsed.ok, true, JSON.stringify(parsed))
    assert.equal(parsed.plain, "HALO")
    assert.equal(parsed.colors.truecolor, true)
    assert.ok(parsed.colors.fg_colors >= 3)
    assert.match(parsed.html, /color:rgb\(255,/)
    assert.equal(parsed.snippet_go, undefined)

    const go = await call("builder_tui_gradient", { text: "HALO", from: "#ff0000", to: "#0000ff", language: "go" })
    assert.equal(go.parsed.ok, true)
    assert.match(go.parsed.snippet_go, /package tuigradient/)
    assert.ok(Array.isArray(go.parsed.presets) && go.parsed.presets.includes("sunset"))

    const bad = await call("builder_tui_gradient", { text: "HALO", preset: "tidak-ada" })
    assert.equal(bad.parsed.ok, false)
    assert.match(bad.parsed.error, /tidak dikenal/)
    const empty = await call("builder_tui_gradient", { text: "  " })
    assert.equal(empty.parsed.ok, false)
  })

  test("capture → keys → audit pada skrip TUI contoh (atau jujur tanpa tmux)", async () => {
    const root = tempRoot()
    const script = path.join(root, "menu.sh")
    fs.writeFileSync(
      script,
      "#!/bin/sh\nprintf 'Menu Utama\\n1. Mulai\\n2. Keluar\\n'\nread -r kunci\nprintf 'Dipilih: %s\\n' \"$kunci\"\nsleep 30\n",
    )
    fs.chmodSync(script, 0o755)
    const { call, cleanup } = await loadPlugin(root)
    try {
      const { parsed: cap } = await call("builder_tui_capture", { command: ["sh", script], cols: 40, rows: 10, waitMs: 4000 })
      if (!cap.ok) {
        assert.match(cap.error, /tmux/)
        return
      }
      assert.match(cap.screen, /Menu Utama/)
      assert.match(cap.screen, /Mulai/)

      const { parsed: after } = await call("builder_tui_keys", { session: cap.session, keys: ["1", "Enter"], waitMs: 3000 })
      assert.equal(after.ok, true, JSON.stringify(after))
      assert.match(after.screen, /Dipilih: 1/)

      const { parsed: audit } = await call("builder_tui_audit", { session: cap.session })
      assert.equal(audit.ok, true)
      assert.equal(audit.cols, 40)

      const { parsed: stopped } = await call("builder_tui_capture", { session: cap.session, stop: true })
      assert.equal(stopped.stopped, true)
      const { parsed: gone } = await call("builder_tui_keys", { session: cap.session, keys: ["1"] })
      assert.equal(gone.ok, false)
    } finally {
      cleanup()
    }
  })

  test("capture default TS: tanpa command memakai script start dari package.json", async () => {
    const root = tempRoot()
    fs.writeFileSync(
      path.join(root, "menu.sh"),
      "#!/bin/sh\nprintf 'Menu TS\\nPilih sesuatu\\n'\nread -r kunci\nprintf 'OK: %s\\n' \"$kunci\"\nsleep 30\n",
    )
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "fixture-tui", private: true, scripts: { start: "sh menu.sh" } }),
    )
    const { call, cleanup } = await loadPlugin(root)
    try {
      const { parsed: cap } = await call("builder_tui_capture", { cols: 40, rows: 10, waitMs: 6000 })
      if (!cap.ok) {
        assert.match(cap.error, /tmux/)
        return
      }
      assert.match(cap.screen, /Menu TS/)
      const { parsed: after } = await call("builder_tui_keys", { session: cap.session, keys: ["x", "Enter"], waitMs: 2000, stop: true })
      assert.match(after.screen, /OK: x/)
    } finally {
      cleanup()
    }
  })

  test("tui_keys key berulang tiba sebagai event terpisah, bukan satu rangkaian", async () => {
    const root = tempRoot()
    const script = path.join(root, "rawread.py")
    fs.writeFileSync(
      script,
      [
        "import os, sys, termios, tty, time",
        "tty.setraw(sys.stdin.fileno())",
        'print("READY", flush=True)',
        "chunks = []",
        "while len(chunks) < 3:",
        "    chunk = os.read(0, 1024)",
        "    if not chunk:",
        "        break",
        "    chunks.append(chunk.decode())",
        'print("CHUNKS:" + ",".join(chunks), flush=True)',
        "time.sleep(30)",
        "",
      ].join("\n"),
    )
    const { call, cleanup } = await loadPlugin(root)
    try {
      const { parsed: cap } = await call("builder_tui_capture", { command: ["python3", script], cols: 40, rows: 10, waitMs: 4000 })
      if (!cap.ok) {
        assert.match(cap.error, /tmux|sesi/)
        return
      }
      const { parsed: after } = await call("builder_tui_keys", { session: cap.session, keys: ["j", "j", "j"], waitMs: 3000, stop: true })
      assert.equal(after.ok, true, JSON.stringify(after))
      assert.match(after.screen, /CHUNKS:j,j,j/)
    } finally {
      cleanup()
    }
  })

  test("sandbox: aplikasi mengubah config salinan, file asli utuh, diff dilaporkan", async () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ theme: "dark" }) + "\n")
    const script = path.join(root, "mutate.js")
    fs.writeFileSync(
      script,
      [
        'const fs = require("fs");',
        'const cfg = JSON.parse(fs.readFileSync("config.json", "utf8"));',
        'cfg.theme = "aurora";',
        'fs.writeFileSync("config.json", JSON.stringify(cfg) + "\\n");',
        'console.log("THEME NOW " + cfg.theme);',
        "setTimeout(() => {}, 30000);",
        "",
      ].join("\n"),
    )
    const before = fs.readFileSync(path.join(root, "config.json"), "utf8")
    const { call, cleanup } = await loadPlugin(root)
    try {
      const { parsed: cap } = await call("builder_tui_capture", {
        command: ["node", script],
        cols: 40,
        rows: 10,
        waitMs: 4000,
        sandbox: true,
        stop: true,
      })
      if (!cap.ok) {
        assert.match(cap.error, /tmux|sesi/)
        return
      }
      assert.match(cap.screen, /THEME NOW aurora/)
      assert.ok(Array.isArray(cap.sandbox_changed_files))
      assert.ok(cap.sandbox_changed_files.some((f: string) => f.includes("config.json")), JSON.stringify(cap.sandbox_changed_files))
      // File asli project tidak berubah satu byte pun.
      assert.equal(fs.readFileSync(path.join(root, "config.json"), "utf8"), before)
    } finally {
      cleanup()
    }
  })

  test("waitFor: pola muncul ditangkap satu panggilan; pola absen timeout jujur", async () => {
    const root = tempRoot()
    const script = path.join(root, "slow.sh")
    fs.writeFileSync(script, "#!/bin/sh\nsleep 1\nprintf 'DATANYA MUNCUL\\n'\nsleep 30\n")
    fs.chmodSync(script, 0o755)
    const { call, cleanup } = await loadPlugin(root)
    try {
      const hit = await call("builder_tui_capture", { command: ["sh", script], cols: 40, rows: 10, waitMs: 8000, waitFor: "DATANYA MUNCUL", stop: true })
      if (!hit.parsed.ok) {
        assert.match(hit.parsed.error, /tmux|sesi/)
        return
      }
      assert.equal(hit.parsed.condition_met, true)
      assert.match(hit.parsed.screen, /DATANYA MUNCUL/)

      const miss = await call("builder_tui_capture", { command: ["sh", script], cols: 40, rows: 10, waitMs: 400, waitFor: "TIDAK PERNAH ADA", stop: true })
      assert.equal(miss.parsed.ok, true, JSON.stringify(miss.parsed))
      assert.equal(miss.parsed.condition_met, false)
    } finally {
      cleanup()
    }
  })

  test("tui_keys: repeat objek dan wheel mouse sebagai event SGR terpisah", async () => {
    const root = tempRoot()
    const script = path.join(root, "mouse.py")
    fs.writeFileSync(
      script,
      [
        "import os, sys, termios, tty, time, re",
        "tty.setraw(sys.stdin.fileno())",
        'sys.stdout.write("\\x1b[?1000h\\x1b[?1006hREADY\\n"); sys.stdout.flush()',
        "os.set_blocking(0, False)",
        "seen = []",
        "keys = 0",
        "end = time.time() + 15",
        "while time.time() < end:",
        "    try:",
        "        data = os.read(0, 1024)",
        "    except BlockingIOError:",
        "        time.sleep(0.02); continue",
        "    if not data:",
        "        continue",
        "    keys += data.count(b'j')",
        "    seen += [m.group(0).decode().replace('\\x1b', 'E') for m in re.finditer(rb'\\x1b\\[<\\d+;\\d+;\\d+[Mm]', data)]",
        "    if keys >= 3 and len(seen) >= 2:",
        "        break",
        "print('KEYS:' + str(keys) + ' MOUSE:' + ','.join(seen), flush=True)",
        "time.sleep(30)",
        "",
      ].join("\n"),
    )
    const { call, cleanup } = await loadPlugin(root)
    try {
      const { parsed: cap } = await call("builder_tui_capture", { command: ["python3", script], cols: 40, rows: 10, waitMs: 4000, waitFor: "READY" })
      if (!cap.ok) {
        assert.match(cap.error, /tmux|sesi/)
        return
      }
      const { parsed: after } = await call("builder_tui_keys", {
        session: cap.session,
        keys: [{ key: "j", repeat: 3, intervalMs: 80 }],
        mouse: { action: "wheel_down", x: 5, y: 3, count: 2 },
        waitMs: 4000,
        waitFor: "KEYS:3",
        stop: true,
      })
      assert.equal(after.ok, true, JSON.stringify(after))
      assert.equal(after.condition_met, true)
      assert.match(after.screen, /KEYS:3/)
      assert.match(after.screen, /MOUSE:.*65;5;3M.*65;5;3M/)
    } finally {
      cleanup()
    }
  })

  test("tui_keys mouse: koordinat tengah default, move, klik kanan, wheel chunked 25", async () => {
    const root = tempRoot()
    const script = path.join(root, "mouse2.py")
    fs.writeFileSync(
      script,
      [
        "import os, sys, tty, time, re",
        "tty.setraw(sys.stdin.fileno())",
        'sys.stdout.write("\\x1b[?1000h\\x1b[?1002h\\x1b[?1003h\\x1b[?1006hREADY2\\n"); sys.stdout.flush()',
        "os.set_blocking(0, False)",
        "seen = []",
        "end = time.time() + 20",
        "while time.time() < end:",
        "    try:",
        "        data = os.read(0, 4096)",
        "    except BlockingIOError:",
        "        time.sleep(0.02); continue",
        "    if not data:",
        "        continue",
        "    seen += [m.group(0).decode().replace('\\x1b', 'E') for m in re.finditer(rb'\\x1b\\[<\\d+;\\d+;\\d+[Mm]', data)]",
        "    moves = seen.count('E[<35;20;5M')",
        "    wheel = seen.count('E[<64;20;5M')",
        "    right = 1 if 'E[<2;7;4m' in seen else 0",
        "    drag = 1 if 'E[<32;9;5M' in seen and 'E[<0;9;5m' in seen else 0",
        "    if moves >= 2 and right and wheel >= 25 and drag:",
        "        print(f'RESULT MOVES:{moves} RIGHT:{right} WHEEL:{wheel} DRAG:{drag}', flush=True)",
        "        break",
        "time.sleep(30)",
        "",
      ].join("\n"),
    )
    const { call, cleanup } = await loadPlugin(root)
    try {
      const { parsed: cap } = await call("builder_tui_capture", { command: ["python3", script], cols: 40, rows: 10, waitMs: 4000, waitFor: "READY2" })
      if (!cap.ok) {
        assert.match(cap.error, /tmux|sesi/)
        return
      }
      const { parsed: mv } = await call("builder_tui_keys", { session: cap.session, mouse: { action: "move", count: 2 }, waitMs: 1200 })
      assert.equal(mv.ok, true, JSON.stringify(mv))
      assert.deepEqual(mv.mouse, { action: "move", x: 20, y: 5, count: 2 })
      const { parsed: click } = await call("builder_tui_keys", { session: cap.session, mouse: { action: "click", button: "right", x: 7, y: 4 }, waitMs: 1200 })
      assert.equal(click.ok, true, JSON.stringify(click))
      assert.deepEqual(click.mouse, { action: "click", x: 7, y: 4, count: 1, button: "right" })
      const { parsed: drag } = await call("builder_tui_keys", { session: cap.session, mouse: { action: "drag", from_x: 4, from_y: 5, x: 9, y: 5 }, waitMs: 1200 })
      assert.equal(drag.ok, true, JSON.stringify(drag))
      assert.deepEqual(drag.mouse, { action: "drag", x: 9, y: 5, count: 1, button: "left", fromX: 4, fromY: 5 })
      const { parsed: after } = await call("builder_tui_keys", {
        session: cap.session,
        mouse: { action: "wheel_up", count: 25 },
        waitMs: 8000,
        waitFor: "WHEEL:25",
        stop: true,
      })
      assert.equal(after.ok, true, JSON.stringify(after))
      assert.equal(after.condition_met, true)
      assert.match(after.screen, /MOVES:2 RIGHT:1 WHEEL:25 DRAG:1/)
      assert.deepEqual(after.mouse, { action: "wheel_up", x: 20, y: 5, count: 25 })
    } finally {
      cleanup()
    }
  })

  test("tui_keys paste: bracketed paste tiba utuh di aplikasi yang mengaktifkannya", async () => {
    const root = tempRoot()
    const script = path.join(root, "paste.py")
    fs.writeFileSync(
      script,
      [
        "import os, sys, tty, time",
        "tty.setraw(sys.stdin.fileno())",
        'sys.stdout.write("\\x1b[?2004hREADY-PASTE\\r\\n"); sys.stdout.flush()',
        "os.set_blocking(0, False)",
        "buf = b''",
        "end = time.time() + 20",
        "while time.time() < end:",
        "    try:",
        "        data = os.read(0, 4096)",
        "    except BlockingIOError:",
        "        time.sleep(0.02); continue",
        "    if not data:",
        "        continue",
        "    buf += data",
        "    if b'\\x1b[201~' in buf:",
        "        start = buf.find(b'\\x1b[200~')",
        "        content = buf[start + 6:buf.find(b'\\x1b[201~')].replace(b'\\r', b'|').replace(b'\\n', b'|')",
        "        print('PASTED:' + content.decode(errors='replace').replace('\\n', '|'), flush=True)",
        "        break",
        "time.sleep(30)",
        "",
      ].join("\n"),
    )
    const { call, cleanup } = await loadPlugin(root)
    try {
      const { parsed: cap } = await call("builder_tui_capture", { command: ["python3", script], cols: 60, rows: 12, waitMs: 4000, waitFor: "READY-PASTE" })
      if (!cap.ok) {
        assert.match(cap.error, /tmux|sesi/)
        return
      }
      const { parsed: after } = await call("builder_tui_keys", {
        session: cap.session,
        keys: [{ paste: "halo paste\nbaris kedua" }],
        waitMs: 8000,
        waitFor: "PASTED:halo paste|baris kedua",
        stop: true,
      })
      assert.equal(after.ok, true, JSON.stringify(after))
      assert.equal(after.condition_met, true)
      assert.match(after.screen, /PASTED:halo paste\|baris kedua/)
    } finally {
      cleanup()
    }
  })

  test("auditTuiTheme: kontras pass/fail, ujung gradien terburuk, colorblind up/down", () => {
    assert.ok(contrastRatioHex("#ffffff", "#000000") > 20)
    const good = auditTuiTheme("bagus", {
      background: "#000000",
      text: "#ffffff",
      up: "#22c55e",
      down: "#ef4444",
      warn: "#f59e0b",
    })
    assert.equal(good.pairs.find((p) => p.role === "text")?.verdict, "pass")
    assert.notEqual(good.colorblind.deuteranopia.verdict, "fail")
    const bad = auditTuiTheme("buruk", { background: "#888888", text: "#777777", muted: "#999999" })
    assert.equal(bad.pairs.find((p) => p.role === "text")?.verdict, "fail")
    assert.equal(bad.verdict, "fail")
    // Gradien dinilai dari ujung terburuknya.
    const grad = auditTuiTheme("gradasi", { background: "#000000", text: ["#ffffff", "#222222"] })
    const textPair = grad.pairs.find((p) => p.role === "text")
    assert.equal(textPair?.verdict, "fail")
    assert.ok((textPair?.endpoints?.length ?? 0) >= 2)
    // Tanpa background eksplisit: asumsi dinyatakan.
    const assumed = auditTuiTheme("polos", { text: "#ffffff" })
    assert.match(assumed.assumption ?? "", /asumsi/)
  })

  test("builder_tui_theme_audit tool: inline themes + palette tunggal", async () => {
    const { call } = await loadPlugin(tempRoot())
    const { parsed } = await call("builder_tui_theme_audit", {
      themes: {
        aurora: { background: "#0b1020", text: "#e6edf3", accent: "#03a5fc", up: "#00ffa3", down: "#ff5e62" },
        pucat: { background: "#8a8a8a", text: "#7a7a7a" },
      },
    })
    assert.equal(parsed.ok, true, JSON.stringify(parsed))
    assert.equal(parsed.themes.length, 2)
    assert.equal(parsed.themes[0].theme, "aurora")
    assert.equal(parsed.themes[1].verdict, "fail")
    const bad = await call("builder_tui_theme_audit", { palette: { text: "bukan-warna" }, defaultBackground: "#000000" })
    assert.equal(bad.parsed.ok, false)
  })

  test("builder_tui_screenshot dari teks ANSI (atau jujur tanpa browser)", async () => {
    const root = tempRoot()
    const { call } = await loadPlugin(root)
    const { parsed } = await call("builder_tui_screenshot", {
      screen: "\u001b[38;2;255;153;102mGradien\u001b[0m polos",
      outFile: "shots/tui.png",
    })
    if (!parsed.ok) {
      assert.match(parsed.error, /browser|chromium/i)
      return
    }
    const bytes = fs.readFileSync(path.join(root, "shots/tui.png"))
    assert.equal(bytes.subarray(0, 4).toString("hex"), "89504e47") // PNG signature
  })

  test("sandbox tanpa command: biner dist/ dipakai + env deterministik diteruskan", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "dist"), { recursive: true })
    fs.writeFileSync(path.join(root, "go.mod"), "module example.com/app\n\ngo 1.22\n")
    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ theme: "dark" }) + "\n")
    const binPath = path.join(root, "dist/app")
    fs.writeFileSync(
      binPath,
      '#!/bin/sh\nprintf "BINRUN NO_COLOR=%s TERM=%s\\n" "$NO_COLOR" "$TERM"\nprintf \'{"theme":"ocean"}\\n\' > config.json\nsleep 30\n',
    )
    fs.chmodSync(binPath, 0o755)
    const { call, cleanup } = await loadPlugin(root)
    try {
      const { parsed: cap } = await call("builder_tui_capture", {
        cols: 60,
        rows: 10,
        waitMs: 4000,
        sandbox: true,
        env: { NO_COLOR: "1", TERM: "xterm-256color" },
        stop: true,
      })
      if (!cap.ok) {
        assert.match(cap.error, /tmux|sesi/)
        return
      }
      assert.match(cap.screen, /BINRUN NO_COLOR=1/)
      assert.ok(cap.sandbox_changed_files.some((f: string) => f.includes("config.json")))
      assert.equal(JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8")).theme, "dark")
    } finally {
      cleanup()
    }
  })

  test("resize di tengah sesi: aplikasi menerima ukuran baru tanpa sesi baru", async () => {
    const root = tempRoot()
    const script = path.join(root, "size.py")
    fs.writeFileSync(
      script,
      [
        "import os, time, sys",
        "while True:",
        "    sz = os.get_terminal_size()",
        "    sys.stdout.write(f'SIZE {sz.columns}x{sz.lines}\\r\\n')",
        "    sys.stdout.flush()",
        "    time.sleep(0.3)",
        "",
      ].join("\n"),
    )
    const { call, cleanup } = await loadPlugin(root)
    try {
      const { parsed: cap } = await call("builder_tui_capture", { command: ["python3", script], cols: 40, rows: 10, waitMs: 4000, waitFor: "SIZE 40x10" })
      if (!cap.ok) {
        assert.match(cap.error, /tmux|sesi/)
        return
      }
      const { parsed: after } = await call("builder_tui_keys", {
        session: cap.session,
        resize: { cols: 25, rows: 12 },
        waitMs: 4000,
        waitFor: "SIZE 25x12",
        stop: true,
      })
      assert.equal(after.ok, true, JSON.stringify(after))
      assert.equal(after.condition_met, true)
      assert.equal(after.cols, 25)
    } finally {
      cleanup()
    }
  })

  test("aggregateBenchmarks: median dari sampel berisik + flag noisy CV>30%", () => {
    const samples = parseBenchmarkOutput(
      [
        "BenchmarkFrame-8  1000  1600000 ns/op  4406 B/op  1054 allocs/op",
        "BenchmarkFrame-8  1000  7700000 ns/op  4406 B/op  1054 allocs/op",
        "BenchmarkFrame-8  1000  2000000 ns/op  4406 B/op  1054 allocs/op",
        "BenchmarkFrame-8  1000  2100000 ns/op  4406 B/op  1054 allocs/op",
        "BenchmarkFrame-8  1000  1900000 ns/op  4406 B/op  1054 allocs/op",
        "BenchmarkStabil-8  1000  500 ns/op  100 B/op  2 allocs/op",
        "BenchmarkStabil-8  1000  510 ns/op  100 B/op  2 allocs/op",
        "BenchmarkStabil-8  1000  490 ns/op  100 B/op  2 allocs/op",
        "BenchmarkStabil-8  1000  505 ns/op  100 B/op  2 allocs/op",
        "BenchmarkStabil-8  1000  495 ns/op  100 B/op  2 allocs/op",
      ].join("\n"),
    )
    assert.equal(samples.length, 10)
    const rows = aggregateBenchmarks(samples)
    assert.equal(rows.length, 2)
    const frame = rows.find((r) => r.benchmark === "BenchmarkFrame")!
    assert.equal(frame.samples, 5)
    assert.equal(frame.median_ns_per_op, 2000000)
    assert.equal(frame.min_ns_per_op, 1600000)
    assert.equal(frame.allocs_per_op, 1054)
    // Sampel 7.7M adalah outlier (modified z-score MAD): dibuang dari
    // mean/CV — mean bersih (1.6+2.0+2.1+1.9)/4 = 1.9M dan tidak lagi noisy,
    // sementara median (atas semua sampel) tetap 2.0M.
    assert.equal(frame.outliers_excluded, 1)
    assert.equal(frame.mean_ns_per_op, 1900000)
    assert.equal(frame.noisy, false)
    const stabil = rows.find((r) => r.benchmark === "BenchmarkStabil")!
    assert.equal(stabil.median_ns_per_op, 500)
    assert.equal(stabil.noisy, false)
    assert.equal(stabil.outliers_excluded, 0)
    // Terurut median tercepat dulu.
    assert.equal(rows[0].benchmark, "BenchmarkStabil")
  })

  test("summarizeTimes membuang outlier dan melaporkan statistik bersih", () => {
    const s = summarizeTimes([100, 102, 98, 101, 99, 500])
    assert.equal(s.runs, 6)
    assert.equal(s.outliers_excluded, 1)
    assert.equal(s.mean_ms, 100)
    assert.equal(s.median_ms, 100)
    assert.equal(s.min_ms, 98)
    assert.equal(s.max_ms, 102)
    assert.equal(s.stddev_ms, 1.414)
  })

  test("builder_bench_cmd: main vs compare terukur, perintah gagal ditolak", async () => {
    const root = tempRoot()
    const { call } = await loadPlugin(root)
    const wait60 = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,60)"
    const { parsed: out } = await call("builder_bench_cmd", {
      command: ["node", "-e", "process.stdout.write('x')"],
      compare: ["node", "-e", wait60],
      runs: 3,
      warmup: 1,
      timeoutMs: 30000,
    })
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.main.runs, 3)
    assert.ok(out.compare.median_ms > out.main.median_ms, JSON.stringify(out))
    assert.ok(out.compare.vs_main_percent > 0)
    const { parsed: fail } = await call("builder_bench_cmd", {
      command: ["node", "-e", "process.exit(3)"],
      runs: 3,
      warmup: 0,
    })
    assert.equal(fail.ok, false)
    assert.match(fail.error, /gagal/)
  })

  test("parseTestOutput: go test, ringkasan jest/pytest, dan error TS terhitung", async () => {
    const { parseTestOutput } = await import("../src/test-run.ts")
    const go = parseTestOutput("--- PASS: TestA (0.00s)\n--- FAIL: TestB (0.01s)\nFAIL\texample.com/x\t0.012s\nok  \texample.com/y\t0.020s\n")
    assert.equal(go.passed, 2)
    assert.equal(go.failed, 2) // --- FAIL + baris FAIL paket
    assert.ok(go.failures.some((f: string) => f.includes("TestB")))

    const jest = parseTestOutput("Tests:       2 failed, 1 skipped, 10 passed, 13 total\n")
    assert.equal(jest.failed, 2)
    assert.equal(jest.passed, 10)
    assert.equal(jest.skipped, 1)
    assert.equal(jest.total, 13)

    const pytest = parseTestOutput("===== 1 failed, 4 passed in 0.52s =====\n")
    assert.equal(pytest.failed, 1)
    assert.equal(pytest.passed, 4)

    const nodeSpec = parseTestOutput("✔ lulus satu (1.2ms)\n✖ gagal satu (2.3ms)\nℹ pass 1\nℹ fail 1\n")
    assert.equal(nodeSpec.passed, 1)
    assert.equal(nodeSpec.failed, 1)

    const tap = parseTestOutput("# pass 69\n# fail 0\n")
    assert.equal(tap.passed, 69)
    assert.equal(tap.failed, 0)
    assert.equal(tap.total, 69)

    const ts = parseTestOutput("src/a.ts(3,5): error TS2322: Type 'string' is not assignable\n".repeat(25), 3)
    assert.equal(ts.failed, 25)
    assert.equal(ts.failures.length, 3)
    assert.equal(ts.failures_truncated, true)
  })

  test("builder_test_cmd: gagal terstruktur, lulus dari ringkasan, timeout jujur, deteksi go.mod", async () => {
    const root = tempRoot()
    const { call } = await loadPlugin(root)

    const failScript = "console.log('--- FAIL: TestFatal (0.01s)'); console.log('FAIL\\texample.com/x'); process.exitCode = 1"
    const { parsed: fail } = await call("builder_test_cmd", { command: ["node", "-e", failScript] })
    assert.equal(fail.ok, false, JSON.stringify(fail))
    assert.equal(fail.code, 1)
    assert.ok(fail.failed >= 1)
    assert.ok(fail.failures.some((f: string) => f.includes("TestFatal")))
    assert.ok(fail.duration_ms >= 0)

    const { parsed: pass } = await call("builder_test_cmd", {
      command: ["node", "-e", "console.log('Tests:       3 passed, 3 total')"],
    })
    assert.equal(pass.ok, true, JSON.stringify(pass))
    assert.equal(pass.passed, 3)
    assert.equal(pass.total, 3)

    const { parsed: slow } = await call("builder_test_cmd", {
      command: ["node", "-e", "setTimeout(() => {}, 5000)"],
      timeoutMs: 1000,
    })
    assert.equal(slow.ok, false)
    assert.equal(slow.timed_out, true)
    assert.match(slow.error, /timeout/)

    const { parsed: noDetect } = await call("builder_test_cmd", { kind: "typecheck" })
    assert.equal(noDetect.ok, false)
    assert.match(noDetect.error, /tidak ada go\.mod/)

    // Auto-deteksi go.mod: suite Go sungguhan yang lulus.
    fs.writeFileSync(path.join(root, "go.mod"), "module example.com/t\n\ngo 1.22\n")
    fs.writeFileSync(path.join(root, "x_test.go"), "package x\n\nimport \"testing\"\n\nfunc TestOk(t *testing.T) {}\n")
    fs.writeFileSync(path.join(root, "x.go"), "package x\n")
    const { parsed: goOut } = await call("builder_test_cmd", {})
    assert.equal(goOut.ok, true, JSON.stringify(goOut))
    assert.match(goOut.command, /go test/)
  })

  test("builder_test_cmd tersembunyi sampai niat test terdeteksi", async () => {
    const { hooks } = await loadPlugin(tempRoot())
    assert.equal(typeof hooks.context, "function")
    const mk = (sessionID: string, text: string) => ({
      sessionID,
      tools: { builder_test_cmd: {}, builder_write_file: {} },
      messages: [{ role: "user", content: [{ type: "text", text }] }],
    })
    const coding = mk("t1", "tambahkan fitur login baru")
    await hooks.context(coding)
    assert.equal(coding.tools.builder_test_cmd, undefined)
    assert.ok(coding.tools.builder_write_file)

    const testing = mk("t1", "jalankan test sekarang")
    await hooks.context(testing)
    assert.ok(testing.tools.builder_test_cmd)
  })

  test("builder_bench merangkum ns/op dari go test -bench (atau jujur tanpa Go)", async () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "go.mod"), "module example.com/bench\n\ngo 1.22\n")
    fs.writeFileSync(
      path.join(root, "x_test.go"),
      [
        "package x",
        "",
        'import "testing"',
        "",
        "func toy(n int) int { s := 0; for i := 0; i < n; i++ { s += i }; return s }",
        "",
        "func BenchmarkRingkas(b *testing.B) {",
        "\tfor i := 0; i < b.N; i++ { _ = toy(100) }",
        "}",
        "",
      ].join("\n"),
    )
    const { call } = await loadPlugin(root)
    const { parsed } = await call("builder_bench", { pattern: "Ringkas" })
    if (!parsed.ok && /go tidak bisa dijalankan/.test(parsed.error ?? "")) return
    assert.equal(parsed.ok, true, JSON.stringify(parsed))
    assert.equal(parsed.rows.length, 1)
    assert.match(parsed.rows[0].benchmark, /BenchmarkRingkas/)
    assert.ok(parsed.rows[0].ns_per_op > 0)
    assert.ok(parsed.rows[0].samples >= 5, JSON.stringify(parsed.rows[0]))
    assert.ok(parsed.rows[0].median_ns_per_op > 0)
    assert.equal(typeof parsed.rows[0].noisy, "boolean")
    assert.equal(parsed.summary.benchmarks, 1)
    assert.equal(parsed.summary.samples_per_benchmark, 5)

    // pkg berawalan "-" tidak boleh menyusup jadi flag go test (-exec).
    const pwn = path.join(root, "pwned")
    const injected = await call("builder_bench", { pkg: `-exec=touch${pwn}` })
    assert.equal(injected.parsed.ok, false)
    assert.match(injected.parsed.error, /tidak valid/)
    assert.ok(!fs.existsSync(pwn))
    const traversal = await call("builder_bench", { pkg: "../..." })
    assert.equal(traversal.parsed.ok, false)
  })

  test("builder_bench_compare: delta alokasi base vs HEAD lewat worktree", async () => {
    const root = tempRoot()
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" })
    try {
      execFileSync("go", ["version"], { stdio: "pipe" })
    } catch {
      return // tanpa Go di host ini, jalur worktree tidak bisa dibuktikan
    }
    git("init", "-b", "main")
    git("config", "user.email", "test@example.com")
    git("config", "user.name", "Test")
    fs.writeFileSync(path.join(root, "go.mod"), "module example.com/benchcmp\n\ngo 1.22\n")
    const benchSrc = (optimized: boolean) =>
      [
        "package x",
        "",
        'import "testing"',
        "",
        optimized
          ? "func toy(n int) int { s := make([]int, 0, n); for i := 0; i < n; i++ { s = append(s, i) }; return len(s) }"
          : "func toy(n int) int { var s []int; for i := 0; i < n; i++ { s = append(s, i) }; return len(s) }",
        "",
        "func BenchmarkToy(b *testing.B) {",
        "\tfor i := 0; i < b.N; i++ { _ = toy(50) }",
        "}",
        "",
      ].join("\n")
    fs.writeFileSync(path.join(root, "x_test.go"), benchSrc(false))
    git("add", "-A")
    git("commit", "-m", "base: append tanpa kapasitas")
    fs.writeFileSync(path.join(root, "x_test.go"), benchSrc(true))
    git("add", "-A")
    git("commit", "-m", "head: prealloc")

    const { call } = await loadPlugin(root)
    const { parsed } = await call("builder_bench_compare", { pattern: "Toy", pprof: true, timeoutMs: 300000 })
    assert.equal(parsed.ok, true, JSON.stringify(parsed))
    assert.equal(parsed.base_ref, "HEAD~1")
    const cmp = parsed.comparisons.find((c: any) => c.benchmark === "BenchmarkToy")
    assert.ok(cmp, JSON.stringify(parsed.comparisons))
    assert.ok(cmp.allocs_per_op_after < cmp.allocs_per_op_before, JSON.stringify(cmp))
    assert.equal(cmp.allocs_regression, false)
    assert.equal(parsed.regressions_allocs.length, 0)
    assert.ok((parsed.pprof_cpu_top?.length ?? 0) > 0, JSON.stringify(parsed.pprof_errors))
    assert.ok((parsed.pprof_mem_top?.length ?? 0) > 0, JSON.stringify(parsed.pprof_errors))
    // Worktree dan direktori temp sudah dibersihkan.
    const worktrees = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: root, encoding: "utf8" })
    assert.equal(worktrees.trim().split("\n").filter((l) => l.startsWith("worktree ")).length, 1)
  })

  test("backtest_sweep: grid x simbol x fee jadi satu tabel, config asli utuh", async () => {
    const root = tempRoot()
    const originalConfig = JSON.stringify({ signal: { zone_pct: 3 } }, null, 2) + "\n"
    fs.writeFileSync(path.join(root, "config.json"), originalConfig)
    fs.mkdirSync(path.join(root, "dist"), { recursive: true })
    const fakeBin = path.join(root, "dist/chronosprem")
    fs.writeFileSync(
      fakeBin,
      [
        "#!/usr/bin/env python3",
        "import sys, json",
        'cfg = json.load(open(sys.argv[sys.argv.index("--config") + 1]))',
        'pair = sys.argv[sys.argv.index("--backtest") + 1]',
        'zone = cfg.get("signal", {}).get("zone_pct", 0)',
        "rets = [10, -5, 20, -2] if zone >= 2 else [5, -1, -2, 3]",
        'dates = ["2026-01-10", "2026-03-10", "2026-09-10", "2026-11-10"]',
        "trades = [{\"entry_date\": d, \"exit_date\": d, \"entry_price\": 100, \"exit_price\": 100, \"exit_reason\": \"tp1\", \"return_pct\": r, \"hit_tp1\": r > 0} for d, r in zip(dates, rets)]",
        "wins = sum(1 for r in rets if r > 0)",
        'summary = {"trades": len(rets), "wins": wins, "win_rate_pct": wins * 100 / len(rets), "tp1_hits": wins, "tp1_hit_rate_pct": wins * 100 / len(rets), "tp2_hits": 0, "invalidations": 0, "avg_return_pct": sum(rets) / len(rets), "median_return_pct": sorted(rets)[1:3] and (sorted(rets)[1] + sorted(rets)[2]) / 2, "total_return_pct": sum(rets), "median_mfe_pct": 0, "median_mae_pct": 0, "median_days_to_tp1": 1}',
        'print(json.dumps({"pair": pair, "bars": 100, "from": "2026-01-01", "to": "2026-12-31", "trades": trades, "summary": summary}))',
        "",
      ].join("\n"),
    )
    fs.chmodSync(fakeBin, 0o755)
    const { call } = await loadPlugin(root)
    const { parsed } = await call("builder_backtest_sweep", {
      symbols: ["AAA/IDR", "BBB/IDR"],
      grid: { "signal.zone_pct": [3, 1] },
      feeScenarios: [
        { name: "base", buyFeeRate: 0, sellFeeRate: 0 },
        { name: "idx", buyFeeRate: 0.0015, sellFeeRate: 0.0015 },
      ],
    })
    assert.equal(parsed.ok, true, JSON.stringify(parsed))
    assert.equal(parsed.rows.length, 8) // 2 grid x 2 simbol x 2 fee
    const zone3 = parsed.rows.find((r: any) => r.symbol === "AAA/IDR" && r.params["signal.zone_pct"] === 3 && r.fee_scenario === "base")
    assert.equal(zone3.trades, 4)
    assert.equal(zone3.winrate_pct, 50)
    assert.equal(zone3.half1.trades, 2)
    assert.equal(zone3.half2.trades, 2)
    const zone3Fee = parsed.rows.find((r: any) => r.symbol === "AAA/IDR" && r.params["signal.zone_pct"] === 3 && r.fee_scenario === "idx")
    assert.ok(zone3Fee.median_return_pct < zone3.median_return_pct)
    assert.equal(fs.readFileSync(path.join(root, "config.json"), "utf8"), originalConfig)
  })

  test("tui_matrix: satu panggilan lintas tema/configPatch x ukuran melaporkan overflow per sel", async () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ theme: "dark" }) + "\n")
    const script = path.join(root, "frame.js")
    fs.writeFileSync(
      script,
      [
        'const fs = require("fs");',
        'const cfg = JSON.parse(fs.readFileSync("config.json", "utf8"));',
        'console.log("THEME " + (cfg.theme || "?") + " ENV " + (process.env.APP_THEME || "-"));',
        'console.log("X".repeat(90));',
        "setTimeout(() => {}, 30000);",
        "",
      ].join("\n"),
    )
    const { call, cleanup } = await loadPlugin(root)
    try {
      const { parsed } = await call("builder_tui_matrix", {
        command: ["node", script],
        themes: [{ name: "aurora", configPatch: { theme: "aurora" }, env: { APP_THEME: "aurora" } }],
        sizes: [
          { cols: 40, rows: 10 },
          { cols: 120, rows: 10 },
        ],
      })
      if (!parsed.ok && /tmux|sesi/.test(parsed.rows?.[0]?.error ?? "")) return
      assert.equal(parsed.cells, 2, JSON.stringify(parsed))
      const narrow = parsed.rows.find((r: any) => r.cols === 40)
      const wide = parsed.rows.find((r: any) => r.cols === 120)
      assert.equal(narrow.ok, false)
      assert.ok(narrow.overflow_issues >= 1)
      assert.equal(wide.ok, true, JSON.stringify(wide))
      assert.ok(wide.ansi_bytes > 0)
      assert.equal(JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8")).theme, "dark")
    } finally {
      cleanup()
    }
  })

  test("builder_tui_studio: deteksi preset python + capture + audit dalam satu laporan", async () => {
    const root = tempRoot()
    fs.writeFileSync(
      path.join(root, "main.py"),
      [
        "import time, sys",
        "print('STUDIO READY banner')",
        "print('menu: q keluar')",
        "sys.stdout.flush()",
        "for line in sys.stdin:",
        "    print(f'ECHO {line.strip()}')",
        "    sys.stdout.flush()",
        "    if line.strip() == 'q': break",
        "",
      ].join("\n"),
    )
    const { call, cleanup } = await loadPlugin(root)
    try {
      const { parsed } = await call("builder_tui_studio", {
        waitFor: "STUDIO READY",
        waitMs: 15000,
        keys: ["halo", "Enter"],
        screenshot: false,
      })
      if (!parsed.ok && /tmux|sesi TUI tidak dikenal/.test(String(parsed.error ?? ""))) return
      assert.equal(parsed.ok, true, JSON.stringify(parsed))
      assert.equal(parsed.lang, "python")
      assert.deepEqual(parsed.command, ["python3", "main.py"])
      assert.match(parsed.screen, /STUDIO READY/)
      assert.match(parsed.screen, /ECHO halo/)
      assert.equal(parsed.session_kept, false)
      assert.equal(parsed.session, undefined)
    } finally {
      cleanup()
    }
  })

  test("builder_tui_studio failOnSlop: laporan gagal dengan saran, tanpa mengubah file", async () => {
    const root = tempRoot()
    const source = [
      "import time",
      "print('┌────────────────┐')",
      "print('│ satu 🚀🚀🚀 │')",
      "print('│ dua            │')",
      "print('│ tiga           │')",
      "print('└────────────────┘')",
      "time.sleep(30)",
      "",
    ].join("\n")
    fs.writeFileSync(path.join(root, "main.py"), source)
    const { call, cleanup } = await loadPlugin(root)
    try {
      const { parsed } = await call("builder_tui_studio", {
        waitFor: "satu",
        waitMs: 15000,
        screenshot: false,
        failOnSlop: true,
        slopThreshold: "low",
      })
      if (!parsed.ok && /tmux|sesi TUI tidak dikenal/.test(String(parsed.error ?? ""))) return
      assert.equal(parsed.ok, false, JSON.stringify(parsed))
      assert.equal(parsed.slop_gate.triggered, true)
      assert.ok(parsed.slop_gate.suggestions.some((s: any) => s.type === "border_heavy" || s.type === "emoji_heavy"), JSON.stringify(parsed.slop_gate))
      assert.equal(fs.readFileSync(path.join(root, "main.py"), "utf8"), source)
    } finally {
      cleanup()
    }
  })

  test("builder_web_studio: url eksplisit + audit statis terpilih dalam satu laporan", async () => {
    const { default: http } = await import("node:http")
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "index.html"), "<!doctype html><html lang=\"id\"><head><title>Studio</title></head><body><h1>Halo studio</h1></body></html>\n")
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" })
      res.end("<!doctype html><html lang=\"id\"><head><title>Studio</title></head><body><h1>Halo studio</h1></body></html>")
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { call, cleanup } = await loadPlugin(root)
    try {
      const port = (server.address() as any).port as number
      const { parsed } = await call("builder_web_studio", {
        url: `http://127.0.0.1:${port}/`,
        screenshot: false,
        audits: ["secrets", "slop"],
      })
      assert.equal(parsed.ok, true, JSON.stringify(parsed))
      assert.equal(parsed.url, `http://127.0.0.1:${port}/`)
      assert.equal(parsed.audits.secrets.ok, true)
      assert.equal(parsed.audits.slop.ok, true)
    } finally {
      cleanup()
      server.close()
    }
  })

  test("builder_web_studio failOnSlop: build ditahan dan saran perbaikan disertakan", async () => {
    const { default: http } = await import("node:http")
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(path.join(root, "src", "style.css"), ".hero{background:linear-gradient(135deg,#667eea,#764ba2)}\n")
    fs.writeFileSync(path.join(root, "index.html"), "<!doctype html><html lang=\"id\"><head><title>Studio</title></head><body><h1>Lorem ipsum</h1></body></html>\n")
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" })
      res.end("<!doctype html><html><body><h1>halo</h1></body></html>")
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { call, cleanup } = await loadPlugin(root)
    try {
      const port = (server.address() as any).port as number
      const url = `http://127.0.0.1:${port}/`
      const gated = await call("builder_web_studio", { url, screenshot: false, audits: ["slop"], build: true, failOnSlop: true })
      assert.equal(gated.parsed.ok, false, JSON.stringify(gated.parsed))
      assert.equal(gated.parsed.build, undefined)
      assert.equal(gated.parsed.slop_gate.triggered, true)
      assert.ok(gated.parsed.slop_gate.suggestions.some((s: any) => s.type === "purple_blue_gradient" && typeof s.suggestion === "string" && s.suggestion.length > 0), JSON.stringify(gated.parsed.slop_gate))
      assert.ok((gated.parsed.errors ?? []).some((e: any) => String(e).includes("slop_gate")), JSON.stringify(gated.parsed.errors))

      const open = await call("builder_web_studio", { url, screenshot: false, audits: ["slop"] })
      assert.equal(open.parsed.ok, true, JSON.stringify(open.parsed))
      assert.equal(open.parsed.slop_gate?.triggered, false)

      const knownKeys = ["purple_blue_gradient|src/style.css", "placeholder_copy|index.html"]
      const knownOnly = await call("builder_web_studio", { url, screenshot: false, audits: ["slop"], build: true, failOnSlop: true, knownSlopFailures: knownKeys, acceptKnownSlop: true })
      assert.equal(knownOnly.parsed.ok, false, JSON.stringify(knownOnly.parsed))
      assert.equal(knownOnly.parsed.slop_gate.verdict, "passed_with_known_failures")
      assert.equal(knownOnly.parsed.slop_gate.counts.new_failures, 0)
      assert.ok(knownOnly.parsed.slop_gate.counts.known_failures >= 1)
      assert.notEqual(knownOnly.parsed.build, undefined)

      const knownNoAccept = await call("builder_web_studio", { url, screenshot: false, audits: ["slop"], build: true, failOnSlop: true, knownSlopFailures: knownKeys })
      assert.equal(knownNoAccept.parsed.ok, false, JSON.stringify(knownNoAccept.parsed))
      assert.equal(knownNoAccept.parsed.build, undefined)
      assert.equal(knownNoAccept.parsed.slop_gate.verdict, "fail")
    } finally {
      cleanup()
      server.close()
    }
  })

  test("waitForScreen adaptif: pola yang muncul setelah jeda tetap tertangkap", async () => {
    const root = tempRoot()
    const script = path.join(root, "late.js")
    fs.writeFileSync(script, 'setTimeout(() => console.log("LATE READY"), 700);\nsetTimeout(() => {}, 30000);\n')
    const started = await startTuiSession({ root, command: ["node", script], cols: 80, rows: 24 })
    if (!started.ok) return // tmux tidak ada di mesin ini
    try {
      const t0 = Date.now()
      const w = await waitForScreen(started.session, root, 8000, undefined, undefined, false, "LATE READY", {
        pollMs: 50,
        adaptive: true,
        maxPollMs: 1000,
      })
      assert.equal(w.conditionMet, true, `pola harus tertangkap: ${JSON.stringify(w)}`)
      assert.match(w.screen, /LATE READY/)
      assert.ok(Date.now() - t0 < 8000)
    } finally {
      await killTuiSession(started.session, root)
    }
  })

  test("tui_audit/screenshot cache sesi: layar tidak berubah -> cached:true", async () => {
    const root = tempRoot()
    const script = path.join(root, "static.js")
    fs.writeFileSync(script, 'console.log("STATIC READY");\nconsole.log("baris kedua");\nsetTimeout(() => {}, 30000);\n')
    const { call, cleanup } = await loadPlugin(root)
    try {
      const cap = await call("builder_tui_capture", { command: ["node", script], waitFor: "STATIC READY", waitMs: 15000 })
      if (!cap.parsed.ok && /tmux|sesi/.test(cap.parsed.error ?? "")) return
      assert.equal(cap.parsed.ok, true, JSON.stringify(cap.parsed))
      const session = cap.parsed.session
      const a1 = await call("builder_tui_audit", { session })
      assert.equal(a1.parsed.ok, true, JSON.stringify(a1.parsed))
      assert.equal(a1.parsed.cached, undefined)
      const a2 = await call("builder_tui_audit", { session })
      assert.equal(a2.parsed.cached, true, JSON.stringify(a2.parsed))
      assert.deepEqual(a2.parsed.issues, a1.parsed.issues)
      const s1 = await call("builder_tui_screenshot", { session })
      if (!s1.parsed.ok) return // browser tidak ada di mesin ini — jalur cache tidak bisa dibuktikan
      const s2 = await call("builder_tui_screenshot", { session })
      assert.equal(s2.parsed.cached, true, JSON.stringify(s2.parsed))
      assert.equal(s2.parsed.file, s1.parsed.file)
      await call("builder_tui_capture", { session, stop: true })
    } finally {
      cleanup()
    }
  })

  test("tui_matrix: app yang mati di start pertama di-retry, bukan gagal selamanya", async () => {
    const root = tempRoot()
    const script = path.join(root, "flaky.js")
    fs.writeFileSync(
      script,
      [
        'const fs = require("fs");',
        'if (!fs.existsSync("started.marker")) { fs.writeFileSync("started.marker", "1"); process.exit(3); }',
        'console.log("READY");',
        'console.log("X".repeat(90));',
        "setTimeout(() => {}, 30000);",
        "",
      ].join("\n"),
    )
    const { call, cleanup } = await loadPlugin(root)
    try {
      const { parsed } = await call("builder_tui_matrix", {
        command: ["node", script],
        sizes: [{ cols: 40, rows: 10 }],
      })
      if (parsed.rows?.[0]?.error && /tmux/.test(parsed.rows[0].error)) return
      assert.equal(parsed.cells, 1, JSON.stringify(parsed))
      // Retry membuat app hidup di percobaan kedua: baris 90 X di cols 40
      // terdeteksi overflow, BUKAN error sesi hilang.
      assert.ok(parsed.rows[0].overflow_issues >= 1, JSON.stringify(parsed.rows[0]))
      assert.equal(parsed.rows[0].error, undefined)
    } finally {
      cleanup()
    }
  })

  test("builder_worktree: create/list/remove worktree terisolasi di sebelah repo", async () => {
    const parent = tempRoot()
    const root = path.join(parent, "repo")
    fs.mkdirSync(root, { recursive: true })
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" })
    git("init", "-b", "main")
    git("config", "user.email", "test@example.com")
    git("config", "user.name", "Test")
    fs.writeFileSync(path.join(root, "hello.txt"), "halo\n")
    git("add", "-A")
    git("commit", "-m", "awal")

    const { call, cleanup } = await loadPlugin(root)
    try {
      const created = await call("builder_worktree", { action: "create", name: "fix-sesi-1" })
      assert.equal(created.parsed.ok, true, JSON.stringify(created.parsed))
      const wtPath = created.parsed.path as string
      assert.ok(fs.existsSync(path.join(wtPath, "hello.txt")))
      assert.equal(fs.readFileSync(path.join(wtPath, "hello.txt"), "utf8"), "halo\n")

      const listed = await call("builder_worktree", { action: "list" })
      assert.equal(listed.parsed.ok, true)
      assert.ok(listed.parsed.worktrees.some((w: any) => w.path === wtPath))

      const bad = await call("builder_worktree", { action: "create", name: "../jahat" })
      assert.equal(bad.parsed.ok, false)

      const removed = await call("builder_worktree", { action: "remove", name: "fix-sesi-1" })
      assert.equal(removed.parsed.ok, true, JSON.stringify(removed.parsed))
      assert.ok(!fs.existsSync(wtPath))

      const gone = await call("builder_worktree", { action: "remove", name: "fix-sesi-1" })
      assert.equal(gone.parsed.ok, false)
      assert.match(gone.parsed.error, /tidak terdaftar/)
    } finally {
      cleanup()
    }
  })

  test("tui_matrix tanpa themes: command default memakai biner dist (layout cmd/* tidak mati)", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "cmd/app"), { recursive: true })
    fs.mkdirSync(path.join(root, "dist"), { recursive: true })
    fs.writeFileSync(path.join(root, "go.mod"), "module example.com/app\n\ngo 1.22\n")
    // main.go TIDAK bisa jalan via `go run .` dari root (memang tidak ada
    // file Go di root) — satu-satunya jalur sehat adalah biner dist/.
    fs.writeFileSync(path.join(root, "cmd/app/main.go"), "package main\n\nfunc main() {}\n")
    const binPath = path.join(root, "dist/app")
    fs.writeFileSync(binPath, '#!/bin/sh\nprintf "READY\\npendek\\n"\nsleep 30\n')
    fs.chmodSync(binPath, 0o755)
    const { call, cleanup } = await loadPlugin(root)
    try {
      const { parsed } = await call("builder_tui_matrix", { sizes: [{ cols: 40, rows: 10 }] })
      assert.equal(parsed.cells, 1, JSON.stringify(parsed))
      assert.equal(parsed.rows[0].ok, true, JSON.stringify(parsed.rows[0]))
      assert.equal(parsed.rows[0].error, undefined)
    } finally {
      cleanup()
    }
  })

  test("htmlToMarkdown: artikel menang atas boilerplate (karakter turun terukur)", () => {
    const article = `<p>${"Isi artikel substantif tentang bot trading di Termux. ".repeat(10)}</p>`
    const html = `<html><body><header><nav>Menu Navigasi ${"tautan ".repeat(40)}</nav></header><main><article><h1>Judul Artikel</h1>${article}</article></main><aside>Sidebar Promo ${"iklan ".repeat(40)}</aside><footer>Copyright 2026 Boilerplate ${"kaki ".repeat(40)}</footer></body></html>`
    const out = htmlToMarkdown(html)
    assert.match(out, /Judul Artikel/)
    assert.match(out, /Isi artikel substantif/)
    assert.doesNotMatch(out, /Menu Navigasi|Sidebar Promo|Copyright 2026/)
    assert.ok(out.length < html.length * 0.5, `output ${out.length} harus < 50% dari html ${html.length}`)
  })

  test("htmlToMarkdown: tanpa article/main tetap buang nav/footer, konten tampil", () => {
    const html = `<body><nav>${"menu ".repeat(30)}</nav><p>Konten halaman biasa yang tetap harus tampil.</p><footer>${"kaki ".repeat(30)}</footer></body>`
    const out = htmlToMarkdown(html)
    assert.match(out, /Konten halaman biasa/)
    assert.doesNotMatch(out, /menu menu|kaki kaki/)
  })

  test("htmlToMarkdown: article mungil tidak menyembunyikan sisa halaman", () => {
    const html = `<body><article><p>Pendek.</p></article><section><p>${"Bagian lain yang substansial dan harus tetap tampil di hasil akhir. ".repeat(6)}</p></section></body>`
    const out = htmlToMarkdown(html)
    assert.match(out, /Bagian lain yang substansial/)
  })

  test("extractMainHtml: pelebaran bertahap article→main→block→full + elemen tersembunyi dibuang", () => {
    const body = (n: number, ch: string) => `<p>${ch.repeat(n)}</p>`
    // Article tersembunyi (display:none) tidak boleh menang atas main terlihat.
    const hiddenFirst = `<body><article style="display:none">${body(200, "x")}</article><main>${body(200, "y")}</main></body>`
    const ex1 = extractMainHtml(hiddenFirst)
    assert.equal(ex1.source, "main")
    assert.ok(!ex1.content.includes("xxx"))
    // Article mungil (<120 teks) melebar ke main.
    const tinyArticle = `<body><article><p>mungil</p></article><main>${body(200, "z")}</main></body>`
    assert.equal(extractMainHtml(tinyArticle).source, "main")
    // Tanpa article/main: blok section terbesar (substansial) menang.
    const noArticle = `<body><div>pendek</div><section>${body(160, "w")}</section></body>`
    const ex3 = extractMainHtml(noArticle)
    assert.equal(ex3.source, "block")
    assert.ok(ex3.content.includes("wwww"))
    // Semua mungil: fallback full (konten tidak pernah hilang).
    const allTiny = `<body><p>halaman mungil saja isinya</p></body>`
    const ex4 = extractMainHtml(allTiny)
    assert.equal(ex4.source, "full")
    assert.match(ex4.content, /halaman mungil/)
    // aria-hidden dan atribut hidden ikut dibuang sebelum pemilihan.
    const aria = `<body><main aria-hidden="true">${body(200, "q")}</main><section>${body(170, "r")}</section></body>`
    const ex5 = extractMainHtml(aria)
    assert.equal(ex5.source, "block")
    assert.ok(!ex5.content.includes("qqq"))
  })

  test("builder_webfetch: retry 503, redirect, cookie jar sesi, rate-limit, cap byte", async () => {
    const { default: http } = await import("node:http")
    const { gzipSync } = await import("node:zlib")
    let flakyHits = 0
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      if (url.pathname === "/flaky") {
        flakyHits++
        if (flakyHits < 3) {
          res.writeHead(503, { "content-type": "text/plain" })
          res.end("sibuk")
          return
        }
        res.writeHead(200, { "content-type": "text/plain" })
        res.end("akhirnya")
        return
      }
      if (url.pathname === "/redir") {
        res.writeHead(302, { location: "/target" })
        res.end()
        return
      }
      if (url.pathname === "/target") {
        res.writeHead(200, { "content-type": "text/plain" })
        res.end("Tiba Tujuan")
        return
      }
      if (url.pathname === "/set") {
        res.writeHead(200, { "content-type": "text/plain", "set-cookie": ["sid=abc123; Path=/"] })
        res.end("tersimpan")
        return
      }
      if (url.pathname === "/who") {
        res.writeHead(200, { "content-type": "text/plain" })
        res.end(`cookie:${req.headers.cookie ?? "-"}`)
        return
      }
      if (url.pathname === "/big") {
        if (req.headers["if-none-match"] === '"big1"') {
          res.writeHead(304, { etag: '"big1"' })
          res.end()
          return
        }
        res.writeHead(200, { "content-type": "text/plain", etag: '"big1"' })
        res.end("x".repeat(10000))
        return
      }
      if (url.pathname === "/page") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        res.end(`<html><body><nav>${"menu ".repeat(60)}</nav><article><h1>Halaman Contoh</h1><p>${"Isi artikel halaman contoh untuk ekstraksi. ".repeat(8)}</p></article><footer>${"kaki ".repeat(60)}</footer></body></html>`)
        return
      }
      if (url.pathname === "/gz") {
        res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" })
        res.end(gzipSync("halo gzip"))
        return
      }
      if (url.pathname === "/etag") {
        if (req.headers["if-none-match"] === '"v1"') {
          res.writeHead(304, { etag: '"v1"' })
          res.end()
          return
        }
        res.writeHead(200, { "content-type": "text/plain", etag: '"v1"' })
        res.end("isi etag")
        return
      }
      res.writeHead(404)
      res.end("tidak ada")
    })
    const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as any).port)))
    const base = `http://127.0.0.1:${port}`
    try {
      const { call } = await loadPlugin(tempRoot())
      const flaky = await call("builder_webfetch", { url: `${base}/flaky`, retries: 3, baseDelayMs: 10 })
      assert.equal(flaky.parsed.ok, true, JSON.stringify(flaky.parsed))
      assert.equal(flaky.parsed.text, "akhirnya")
      assert.equal(flaky.parsed.attempts, 3)
      assert.equal(typeof flaky.parsed.duration_ms, "number")
      assert.ok(flaky.parsed.duration_ms >= 0)
      assert.equal(flaky.parsed.attempt_ms.length, 3)
      assert.ok(flaky.parsed.attempt_ms.every((ms: number) => ms >= 0))
      assert.ok(flaky.parsed.attempt_ms.reduce((s: number, a: number) => s + a, 0) <= flaky.parsed.duration_ms)

      const redir = await call("builder_webfetch", { url: `${base}/redir` })
      assert.equal(redir.parsed.ok, true)
      assert.equal(redir.parsed.redirects, 1)
      assert.match(redir.parsed.text, /Tiba Tujuan/)
      assert.equal(redir.parsed.attempt_ms.length, 1)

      await call("builder_webfetch", { url: `${base}/set` })
      const who = await call("builder_webfetch", { url: `${base}/who` })
      assert.match(who.parsed.text, /cookie:sid=abc123/)

      const t0 = Date.now()
      await call("builder_webfetch", { url: `${base}/target`, minIntervalMs: 350 })
      await call("builder_webfetch", { url: `${base}/target`, minIntervalMs: 350 })
      const elapsed = Date.now() - t0
      assert.ok(elapsed >= 300, `rate-limit: dua request berjarak 350ms, elapsed=${elapsed}ms`)

      const big = await call("builder_webfetch", { url: `${base}/big`, maxBytes: 1024 })
      assert.equal(big.parsed.truncated, true)
      assert.ok(big.parsed.text.length <= 1024)

      const gz = await call("builder_webfetch", { url: `${base}/gz` })
      assert.equal(gz.parsed.ok, true, JSON.stringify(gz.parsed))
      assert.equal(gz.parsed.text, "halo gzip")

      const etag1 = await call("builder_webfetch", { url: `${base}/etag` })
      assert.equal(etag1.parsed.text, "isi etag")
      assert.notEqual(etag1.parsed.cached, true)
      const etag2 = await call("builder_webfetch", { url: `${base}/etag` })
      assert.equal(etag2.parsed.ok, true, JSON.stringify(etag2.parsed))
      assert.equal(etag2.parsed.text, "isi etag")
      assert.equal(etag2.parsed.cached, true)

      // Regresi: replay cache 304 wajib menghormati maxBytes panggilan
      // ini yang lebih kecil dari body yang tersimpan (bug 1 Jan 2027).
      const bigFull = await call("builder_webfetch", { url: `${base}/big` })
      assert.equal(bigFull.parsed.text.length, 10000, JSON.stringify(bigFull.parsed).slice(0, 300))
      const bigCachedSmall = await call("builder_webfetch", { url: `${base}/big`, maxBytes: 1024 })
      assert.equal(bigCachedSmall.parsed.cached, true, JSON.stringify(bigCachedSmall.parsed).slice(0, 300))
      assert.equal(bigCachedSmall.parsed.truncated, true)
      assert.ok(bigCachedSmall.parsed.text.length <= 1024, `cached cap dilanggar: ${bigCachedSmall.parsed.text.length}`)

      const page = await call("builder_webfetch", { url: `${base}/page` })
      assert.equal(page.parsed.ok, true, JSON.stringify(page.parsed))
      assert.equal(page.parsed.extraction_source, "article")
      assert.ok(page.parsed.extraction_chars > 0)
      assert.ok(page.parsed.full_chars > page.parsed.extraction_chars)
      assert.match(page.parsed.text, /Halaman Contoh/)
      assert.doesNotMatch(page.parsed.text, /menu menu menu/)

      const cred = await call("builder_webfetch", { url: "https://user:pass@example.com/x" })
      assert.equal(cred.parsed.ok, false)
      assert.match(cred.parsed.error, /berkredensial/)

      // Jalur error sesudah attempt mulai tetap membawa timing.
      const refused = await call("builder_webfetch", { url: "http://127.0.0.1:1/", retries: 1, baseDelayMs: 10, timeoutMs: 5000 })
      assert.equal(refused.parsed.ok, false)
      assert.equal(typeof refused.parsed.duration_ms, "number")
      assert.equal(refused.parsed.attempt_ms.length, 2)

      // POST tidak pernah jalan apalagi di-retry.
      const post = await call("builder_webfetch", { url: `${base}/target`, method: "POST" })
      assert.equal(post.parsed.ok, false)
      assert.match(post.parsed.error, /hanya GET/)
      assert.equal(await call("builder_webfetch", { url: `${base}/flaky`, method: "POST", retries: 3 }).then((r) => r.parsed.ok), false)
    } finally {
      server.close()
    }
  })

  test("builder_webfetch keep-alive: dua fetch berurutan satu origin memakai satu koneksi", async () => {
    const { default: http } = await import("node:http")
    let connections = 0
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" })
      res.end("halo")
    })
    server.on("connection", () => {
      connections++
    })
    const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as any).port)))
    try {
      const { call } = await loadPlugin(tempRoot())
      const a = await call("builder_webfetch", { url: `http://127.0.0.1:${port}/hello` })
      const b = await call("builder_webfetch", { url: `http://127.0.0.1:${port}/hello` })
      assert.equal(a.parsed.ok, true, JSON.stringify(a.parsed))
      assert.equal(b.parsed.ok, true, JSON.stringify(b.parsed))
      assert.equal(connections, 1)
    } finally {
      server.close()
    }
  })

  test("runInBrowser: waitUntil networkidle + waitForSelector menunggu halaman siap", async (t) => {
    if (!findBrowser()) return t.skip("browser tidak tersedia")
    const { default: http } = await import("node:http")
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      if (url.pathname === "/slow") {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "text/plain" })
          res.end("lambat")
        }, 900)
        return
      }
      res.writeHead(200, { "content-type": "text/html" })
      res.end(`<html><head><title>Uji Tunggu</title></head><body><script>
        fetch("/slow").catch(() => {});
        setTimeout(() => { document.body.innerHTML = '<div id="done">siap</div>'; }, 700);
      </script></body></html>`)
    })
    const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as any).port)))
    const base = `http://127.0.0.1:${port}`
    try {
      const r = await runInBrowser({
        url: `${base}/`,
        width: 800,
        height: 600,
        timeoutMs: 30000,
        expression: "document.querySelector('#done')?.textContent ?? ''",
        waitUntil: "networkidle",
        networkIdleMs: 200,
        waitForSelector: "#done",
        waitForTimeoutMs: 10000,
      })
      assert.equal(r.ok, true, JSON.stringify(r))
      if (r.ok) assert.equal(r.value, "siap")

      const timedOut = await runInBrowser({
        url: `${base}/`,
        width: 800,
        height: 600,
        timeoutMs: 30000,
        expression: "1",
        waitForSelector: "#tidak-ada",
        waitForTimeoutMs: 800,
      })
      assert.equal(timedOut.ok, false, JSON.stringify(timedOut))
      if (!timedOut.ok) assert.match(timedOut.error, /waitForSelector timeout/)
    } finally {
      server.close()
    }
  })

  test("sesi TUI yang disimpan kedaluwarsa oleh idle TTL", async () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "main.py"), "import time\nprint('TTL READY', flush=True)\ntime.sleep(60)\n")
    const prevTtl = process.env.BUILDER_TUI_IDLE_TTL_MS
    process.env.BUILDER_TUI_IDLE_TTL_MS = "300"
    const started = await startTuiSession({ root, command: ["python3", "main.py"], cols: 80, rows: 24 })
    if (!started.ok) {
      if (prevTtl === undefined) delete process.env.BUILDER_TUI_IDLE_TTL_MS
      else process.env.BUILDER_TUI_IDLE_TTL_MS = prevTtl
      return
    }
    try {
      const first = await captureTuiSession(started.session, root, undefined, true)
      assert.equal(first.ok, true, JSON.stringify(first))
      await new Promise((r) => setTimeout(r, 700))
      const second = await captureTuiSession(started.session, root, undefined, true)
      assert.equal(second.ok, false, JSON.stringify(second))
    } finally {
      if (prevTtl === undefined) delete process.env.BUILDER_TUI_IDLE_TTL_MS
      else process.env.BUILDER_TUI_IDLE_TTL_MS = prevTtl
      await killTuiSession(started.session, root)
    }
  })

  test("killTuiSession memverifikasi sesi benar-benar mati (idempoten)", async () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "main.py"), "import time\nprint('KILL READY', flush=True)\ntime.sleep(60)\n")
    const started = await startTuiSession({ root, command: ["python3", "main.py"], cols: 80, rows: 24 })
    if (!started.ok) return
    try {
      const cap = await captureTuiSession(started.session, root, undefined, true)
      assert.equal(cap.ok, true, JSON.stringify(cap))
      assert.equal(await killTuiSession(started.session, root), true)
      const after = await captureTuiSession(started.session, root, undefined, true)
      assert.equal(after.ok, false, JSON.stringify(after))
      // Membunuh sesi yang sudah mati juga dilaporkan selesai (idempoten).
      assert.equal(await killTuiSession(started.session, root), true)
    } finally {
      await killTuiSession(started.session, root)
    }
  })

  test("builder_webfetch: challenge Cloudflare jatuh ke fallback Lightpanda (CDP)", async () => {
    const { default: http } = await import("node:http")
    const server = http.createServer((req, res) => {
      const ua = String(req.headers["user-agent"] ?? "")
      if (/Lightpanda/.test(ua)) {
        res.writeHead(200, { "content-type": "text/html" })
        res.end("<html><head><title>Asli</title></head><body><h1>Konten Asli Lolos</h1></body></html>")
        return
      }
      res.writeHead(403, { "content-type": "text/html", server: "cloudflare" })
      res.end("<html><head><title>Just a moment...</title></head><body>challenges.cloudflare.com — enable javascript and cookies</body></html>")
    })
    const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as any).port)))
    try {
      const { call } = await loadPlugin(tempRoot())
      const { parsed } = await call("builder_webfetch", { url: `http://127.0.0.1:${port}/cfpage`, timeoutMs: 60000 })
      if (parsed.via === "direct" && /fallback browser gagal/.test(parsed.error ?? "")) return // tanpa lightpanda terinstall
      assert.equal(parsed.ok, true, JSON.stringify(parsed))
      assert.match(String(parsed.via), /^(vpanda|lightpanda)$/, JSON.stringify(parsed))
      assert.match(parsed.text, /Konten Asli Lolos/)
    } finally {
      server.close()
    }
  })

  test("builder_webfetch: Lightpanda gagal di semua jalur -> fallback Chromium via vpanda-helper", async () => {
    const { default: http } = await import("node:http")
    const server = http.createServer((_req, res) => {
      res.writeHead(403, { "content-type": "text/html", server: "cloudflare" })
      res.end("<html><head><title>Just a moment...</title></head><body>challenges.cloudflare.com — enable javascript and cookies</body></html>")
    })
    const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as any).port)))
    // Helper palsu: backend lightpanda gagal di goto, backend chromium sukses.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vpanda-fake-chromium-"))
    const fakeHelper = path.join(dir, "vpanda-helper")
    const fakeBody = [
      "#!" + process.execPath,
      "let buf = '', pageUrl = '', backend = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      "  buf += chunk;",
      "  let i;",
      "  while ((i = buf.indexOf('\\n')) >= 0) {",
      "    const line = buf.slice(0, i); buf = buf.slice(i + 1);",
      "    if (!line.trim()) continue;",
      "    const req = JSON.parse(line);",
      "    const send = (ok, result, error) => process.stdout.write(JSON.stringify({ id: req.id, ok, result, error }) + '\\n');",
      "    if (req.op === 'launch') { backend = req.backend || 'lightpanda'; send(true, { backend }); }",
      "    else if (req.op === 'new_page') send(true, { page: 1 });",
      "    else if (req.op === 'goto') {",
      "      if (backend !== 'chromium') { send(false, null, 'backend lightpanda contoh gagal'); continue; }",
      "      pageUrl = req.url; send(true, { url: pageUrl });",
      "    }",
      "    else if (req.op === 'evaluate_any') send(true, { title: 'Asli', url: pageUrl, html: '<html><body><h1>Konten Asli Lolos</h1></body></html>', text: 'Konten Asli Lolos' });",
      "    else if (req.op === 'close') { send(true, null); process.exit(0); }",
      "    else send(true, null);",
      "  }",
      "});",
      "",
    ].join("\n")
    fs.writeFileSync(fakeHelper, fakeBody)
    fs.chmodSync(fakeHelper, 0o755)
    const dummyChromium = path.join(dir, "chromium")
    fs.writeFileSync(dummyChromium, "#!/bin/sh\nexit 1\n")
    fs.chmodSync(dummyChromium, 0o755)
    try {
      const { call } = await loadPlugin(tempRoot(), {
        vpandaHelperPath: fakeHelper,
        lightpandaPath: "/tidak/ada/lightpanda",
        browserPath: dummyChromium,
      })
      const { parsed } = await call("builder_webfetch", { url: `http://127.0.0.1:${port}/cfpage`, timeoutMs: 60000 })
      assert.equal(parsed.ok, true, JSON.stringify(parsed))
      assert.equal(parsed.via, "vpanda-chromium", JSON.stringify(parsed))
      assert.match(parsed.text, /Konten Asli Lolos/)
    } finally {
      server.close()
    }
  })

  test("builder_webfetch: challenge yang tak reda menghasilkan handoff waiting_on_user", async () => {
    const { default: http } = await import("node:http")
    const server = http.createServer((_req, res) => {
      res.writeHead(403, { "content-type": "text/html", server: "cloudflare" })
      res.end("<html><head><title>Just a moment...</title></head><body>challenges.cloudflare.com — enable javascript and cookies</body></html>")
    })
    const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as any).port)))
    try {
      const { call } = await loadPlugin(tempRoot())
      const { parsed } = await call("builder_webfetch", { url: `http://127.0.0.1:${port}/cfpage`, timeoutMs: 60000 })
      if (parsed.via === "direct" && /browser/i.test(String(parsed.error ?? "")) && !parsed.handoff) return // tanpa lightpanda lokal
      assert.equal(parsed.ok, false, JSON.stringify(parsed))
      assert.equal(parsed.handoff?.state, "waiting_on_user")
      assert.equal(parsed.handoff?.reason, "cloudflare_challenge")
      assert.equal(parsed.handoff?.resume?.tool, "builder_webfetch")
    } finally {
      server.close()
    }
  })

  test("sandboxFiles di luar proyek ditolak sebelum sesi dibuat", async () => {
    const { call } = await loadPlugin(tempRoot())
    const { parsed } = await call("builder_tui_capture", { command: ["true"], sandboxFiles: ["../rahasia.txt"] })
    assert.equal(parsed.ok, false)
    assert.match(parsed.error, /sandboxFiles/)
  })

  test("tui_capture menolak sesi asing dan command tak valid", async () => {
    const { call } = await loadPlugin(tempRoot())
    const { parsed: unknown } = await call("builder_tui_keys", { session: "bukan-sesi-kita", keys: ["q"] })
    assert.equal(unknown.ok, false)
    const { parsed: badCols } = await call("builder_tui_capture", { command: ["true"], cols: 5 })
    assert.equal(badCols.ok, false)
  })
})

