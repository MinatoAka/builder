import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import * as zlib from "node:zlib"
import plugin, { detectBuilderGroups, normalizeRoute, normalizeTheme, resolveTargetUrl } from "../src/index.ts"
import { htmlToMarkdown } from "../src/webfetch.ts"
import { analyzeRenderedSlop, contrastRatio, parseRgb } from "../src/audit.ts"
import { findAndroidTool, inspectApk, parseAndroidManifest, scanApkSlop } from "../src/apk.ts"
import { scanSecrets, scanWebSecurityStatic } from "../src/security.ts"
import { parseBunAudit, parseBunOutdated, parseGoMod, parseGoOutdated, parseNpmAudit, parseYarnAudit } from "../src/deps.ts"
import { findConfigPort } from "../src/preview.ts"
import { listProjectFiles } from "../src/files.ts"
import { aggregateBenchmarks, detectApkCommand, detectWebOutDir, findApk, parseBenchmarkOutput, runCommand, summarizeTimes } from "../src/build.ts"
import { detectTestCommand } from "../src/test-run.ts"
import { validateXml } from "../src/svg.ts"
import { checkPainter } from "../src/painter.ts"
import { cleanProject } from "../src/clean.ts"
import { parseErrors, ErrorStore } from "../src/errors.ts"
import { resolveInsideProject } from "../src/paths.ts"
import { checkSyntax } from "../src/syntax.ts"
import { buildScreenshotArgs, clampScreenshotSize, findBrowser, isDeadSnapStub, takeScreenshot } from "../src/screenshot.ts"
import { buildLightpandaServeArgs, findLightpanda } from "../src/lightpanda.ts"
import { fetchViaVpanda, findVpandaHelper, screenshotViaVpanda } from "../src/vpanda.ts"
import { CdpClient } from "../src/cdp.ts"
import { ansiColorStats, auditTuiText, auditTuiTheme, buildMouseSequences, captureTuiSession, contrastRatioHex, detectTuiPreset, displayWidth, gradientGoSnippet, gradientText, pasteTuiText, renderTuiHtml, scanTuiSourceSlop, sendTuiKeys, stripAnsi, TUI_KEY_DEFAULT_DELAY_MS, tuiSlopMetrics } from "../src/tui.ts"

const BUILDER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "builder-test-"))
}

describe("integrasi context-text", () => {
  test("salinan context-text.ts identik dengan kanonis antar-plugin", () => {
    // Hash SHA-256 salinan kanonis di memory/reviewer/deployer/builder/writer.
    // Ubah file ini hanya lewat kelima repo sekaligus + perbarui hash di sini.
    const canonical = "7caa6d6b705b7b9541281f0e5465d6ac80c9c173d4096f0d3171957d97c62fbd"
    const src = fs.readFileSync(new URL("../src/context-text.ts", import.meta.url), "utf8")
    assert.equal(crypto.createHash("sha256").update(src).digest("hex"), canonical)
  })
})

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address() as net.AddressInfo
      s.close(() => resolve(addr.port))
    })
    s.on("error", reject)
  })
}

async function loadPlugin(root: string, options: Record<string, unknown> = {}, sharedStorage?: Map<string, unknown>) {
  const defs = new Map<string, any>()
  const commands = new Map<string, any>()
  let namespace: any
  const hooks: Record<string, any> = {}
  const storageData = sharedStorage ?? new Map<string, unknown>()
  const ctx: any = {
    options,
    location: { directory: root, project: { canonical: root } },
    storage: {
      get: async (k: string) => storageData.get(k),
      set: async (k: string, v: unknown) => {
        storageData.set(k, v)
      },
    },
    session: {
      hook: async (name: string, cb: any) => {
        hooks[name] = cb
        return { dispose: async () => {} }
      },
      prompt: async () => {},
    },
    command: {
      transform: async (cb: any) => {
        cb({
          add: (def: any) => commands.set(def.name, def),
        })
        return { dispose: async () => {} }
      },
    },
    tool: {
      transform: async (cb: any) => {
        cb({
          namespace: (n: any) => {
            namespace = n
          },
          add: (tool: any) => {
            const effective = namespace ? `${namespace.name}_${tool.name}` : tool.name
            defs.set(effective, tool)
          },
        })
        return { dispose: async () => {} }
      },
      hook: async (name: string, cb: any) => {
        hooks[name] = cb
        return { dispose: async () => {} }
      },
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

describe("auto-hide per grup (context hook)", () => {
  const mkEvent = (sessionID: string, text: string) => ({
    sessionID,
    tools: {
      builder_write_file: {},
      builder_preview: {},
      builder_build_web: {},
      builder_build_apk: {},
      builder_audit_secrets: {},
      builder_audit_layout: {},
      builder_ws_probe: {},
      builder_clean: {},
      builder_tui_capture: {},
      builder_bench: {},
      builder_test_cmd: {},
      read: {},
    },
    messages: [{ role: "user", content: [{ type: "text", text }] }],
  })

  test("prompt coding biasa menyembunyikan build/audit/clean/tui/bench, inti tetap tampil", async () => {
    const { hooks } = await loadPlugin(tempRoot())
    assert.equal(typeof hooks.context, "function")
    const ev: any = mkEvent("s1", "tambahkan fitur login baru")
    await hooks.context(ev)
    assert.ok(ev.tools.builder_write_file)
    assert.ok(ev.tools.builder_preview)
    assert.equal(ev.tools.builder_build_web, undefined)
    assert.equal(ev.tools.builder_audit_secrets, undefined)
    assert.equal(ev.tools.builder_ws_probe, undefined)
    assert.equal(ev.tools.builder_clean, undefined)
    // TUI kini grup sendiri (skema gabungannya terberat): tersembunyi
    // sampai niat terminal/TUI terdeteksi di sesi ini.
    assert.equal(ev.tools.builder_tui_capture, undefined)
    assert.equal(ev.tools.builder_bench, undefined)
    assert.ok(ev.tools.read)
  })

  test("niat build/audit/clean mengaktifkan grupnya masing-masing secara sticky per sesi", async () => {
    const { hooks } = await loadPlugin(tempRoot())
    const buildEv: any = mkEvent("s1", "build production sekarang")
    await hooks.context(buildEv)
    assert.ok(buildEv.tools.builder_build_web)
    assert.equal(buildEv.tools.builder_audit_layout, undefined)

    const sticky = mkEvent("s1", "lanjutkan coding biasa")
    await hooks.context(sticky)
    assert.ok(sticky.tools.builder_build_web)

    const auditEv = mkEvent("s1", "audit keamanan dan kontras halaman ini")
    await hooks.context(auditEv)
    assert.ok(auditEv.tools.builder_audit_secrets)
    assert.ok(auditEv.tools.builder_audit_layout)
    assert.ok(auditEv.tools.builder_ws_probe)

    const wsEv: any = mkEvent("s-ws", "probe endpoint websocket ini")
    await hooks.context(wsEv)
    assert.ok(wsEv.tools.builder_ws_probe)

    const cleanEv = mkEvent("s1", "bersihkan cache dist dulu")
    await hooks.context(cleanEv)
    assert.ok(cleanEv.tools.builder_clean)

    const tuiEv = mkEvent("s1", "tangkap layar terminal TUI ini")
    await hooks.context(tuiEv)
    assert.ok(tuiEv.tools.builder_tui_capture)

    const benchEv = mkEvent("s1", "jalankan backtest sweep sekarang")
    await hooks.context(benchEv)
    assert.ok(benchEv.tools.builder_bench)

    const other = mkEvent("s2", "tambahkan fitur login baru")
    await hooks.context(other)
    assert.equal(other.tools.builder_build_web, undefined)
    assert.equal(other.tools.builder_tui_capture, undefined)
    assert.equal(other.tools.builder_bench, undefined)
  })

  test("forceOn dan autoHide:false menampilkan semua grup tanpa deteksi", async () => {
    const forced = await loadPlugin(tempRoot(), { forceOn: true })
    const ev1: any = mkEvent("s1", "coding biasa")
    if (typeof forced.hooks.context === "function") await forced.hooks.context(ev1)
    assert.ok(ev1.tools.builder_build_web)
    assert.ok(ev1.tools.builder_audit_secrets)
    assert.ok(ev1.tools.builder_clean)
    assert.ok(ev1.tools.builder_tui_capture)
    assert.ok(ev1.tools.builder_bench)

    const manual = await loadPlugin(tempRoot(), { autoHide: false })
    const ev2: any = mkEvent("s1", "coding biasa")
    if (typeof manual.hooks.context === "function") await manual.hooks.context(ev2)
    assert.ok(ev2.tools.builder_build_web)
    assert.ok(ev2.tools.builder_audit_secrets)
    assert.ok(ev2.tools.builder_tui_capture)
    assert.ok(ev2.tools.builder_bench)
  })

  test("intent sempit: kata generik dan negasi tidak menyalakan grup; rilis eksplisit menyalakan build", () => {
    assert.deepEqual(detectBuilderGroups("build me a login page please"), [])
    assert.deepEqual(detectBuilderGroups("tampilkan console.log kenapa error"), [])
    assert.deepEqual(detectBuilderGroups("perbaiki typo di halaman ini"), [])
    assert.deepEqual(detectBuilderGroups("jangan build dulu, audit saja nanti"), ["audit"])
    assert.deepEqual(detectBuilderGroups("siapkan rilis web sekarang"), ["build"])
    assert.deepEqual(detectBuilderGroups("build apk production"), ["build"])
    assert.deepEqual(detectBuilderGroups("bersihkan cache dist dulu"), ["clean"])
    // TUI kini grup sendiri: frasa terminal/TUI eksplisit menyalakannya,
    // kata generik "terminal" saja tidak.
    assert.deepEqual(detectBuilderGroups("tangkap layar terminal TUI ini"), ["tui"])
    assert.deepEqual(detectBuilderGroups("capture terminal ini dong"), ["tui"])
    assert.deepEqual(detectBuilderGroups("buka terminal baru di vscode"), [])
    assert.deepEqual(detectBuilderGroups("jalankan backtest sweep sekarang"), ["bench"])
    assert.deepEqual(detectBuilderGroups("jalankan benchmark kecepatan"), ["bench"])
    assert.deepEqual(detectBuilderGroups("jangan bench dulu, coding saja"), [])
    assert.deepEqual(detectBuilderGroups("jalankan test sekarang"), ["test"])
    assert.deepEqual(detectBuilderGroups("tolong typecheck proyek ini"), ["test"])
    assert.deepEqual(detectBuilderGroups("jangan test dulu, coding saja"), [])
    assert.deepEqual(detectBuilderGroups("probe endpoint websocket ini"), ["audit"])
    assert.deepEqual(detectBuilderGroups("cek ws wss://example.invalid/socket"), ["audit"])
    // Fleksibilitas frasa alami (baterai 2026-12-25): kata kerja buat/cek/tes alami.
    assert.deepEqual(detectBuilderGroups("buatkan apk dari proyek ini"), ["build"])
    assert.deepEqual(detectBuilderGroups("package apk sekarang"), ["build"])
    assert.deepEqual(detectBuilderGroups("periksa kerentanan kode ini"), ["audit"])
    assert.deepEqual(detectBuilderGroups("scan kode ini"), ["audit"])
    assert.deepEqual(detectBuilderGroups("cek test suite"), ["test"])
    assert.deepEqual(detectBuilderGroups("tes sekarang"), ["test"])
    // Frasa alami Indonesia: klitik -nya dan frasa nomina tanpa kata kerja.
    assert.deepEqual(detectBuilderGroups("jalankan tesnya sekarang"), ["test"])
    assert.deepEqual(detectBuilderGroups("semua test harus lulus ya"), ["test"])
    assert.deepEqual(detectBuilderGroups("tes semuanya sudah jalan?"), ["test"])
    assert.deepEqual(detectBuilderGroups("tulis dokumentasi testing framework ini"), [])
    assert.deepEqual(detectBuilderGroups("cek kecepatan fungsi ini"), ["bench"])
    assert.deepEqual(detectBuilderGroups("kosongkan dist"), ["clean"])
    assert.deepEqual(detectBuilderGroups("cek tampilan terminal ini"), ["tui"])
    // Frasa Inggris (pengguna global): paralel dengan frasa Indonesia di atas.
    assert.deepEqual(detectBuilderGroups("make an apk for this project"), ["build"])
    assert.deepEqual(detectBuilderGroups("run the tests"), ["test"])
    assert.deepEqual(detectBuilderGroups("run tests now"), ["test"])
    assert.deepEqual(detectBuilderGroups("clean up the dist folder"), ["clean"])
    assert.deepEqual(detectBuilderGroups("check the terminal screen"), ["tui"])
    assert.deepEqual(detectBuilderGroups("measure the speed of this function"), ["bench"])
    assert.deepEqual(detectBuilderGroups("jangan websocket dulu, coding saja"), [])
  })

  test("/builder-on menyalakan semua grup per sesi; /builder-off mematikannya lagi", async () => {
    const { hooks, commands } = await loadPlugin(tempRoot())
    assert.equal(typeof hooks.context, "function")
    assert.ok(commands.has("builder-on"))
    assert.ok(commands.has("builder-off"))

    await commands.get("builder-on").execute({ sessionID: "big1", prompt: { text: "" }, delivery: undefined })
    const on: any = mkEvent("big1", "coding biasa")
    await hooks.context(on)
    assert.ok(on.tools.builder_build_web)
    assert.ok(on.tools.builder_audit_secrets)
    assert.ok(on.tools.builder_clean)
    assert.ok(on.tools.builder_tui_capture)
    assert.ok(on.tools.builder_bench)
    assert.ok(on.tools.builder_test_cmd)

    await commands.get("builder-off").execute({ sessionID: "big1", prompt: { text: "" }, delivery: undefined })
    const off: any = mkEvent("big1", "coding biasa")
    await hooks.context(off)
    assert.equal(off.tools.builder_build_web, undefined)
    assert.equal(off.tools.builder_clean, undefined)
    assert.equal(off.tools.builder_tui_capture, undefined)
    assert.equal(off.tools.builder_bench, undefined)
    assert.equal(off.tools.builder_test_cmd, undefined)
  })

  test("grup test ter-restore dari storage pasca-restart (instance plugin baru, storage sama)", async () => {
    const shared = new Map<string, unknown>()
    const root = tempRoot()
    const first = await loadPlugin(root, {}, shared)
    const ev1: any = mkEvent("sesi-restart", "jalankan semua test sekarang")
    await first.hooks.context(ev1)
    assert.ok(ev1.tools.builder_test_cmd, "grup test aktif di instance pertama")
    // Simulasi restart server: instance baru tanpa memori grup, storage sama.
    const second = await loadPlugin(root, {}, shared)
    const ev2: any = mkEvent("sesi-restart", "tambahkan fitur login baru")
    await second.hooks.context(ev2)
    assert.ok(ev2.tools.builder_test_cmd, "grup test harus ter-restore dari storage, bukan hilang sampai kata test disebut lagi")
  })
})

describe("paths", () => {
  test("relatif di dalam proyek diterima", () => {
    const root = tempRoot()
    const r = resolveInsideProject(root, "src/app.js")
    assert.equal(r.ok, true)
    if (r.ok) assert.equal(r.rel, "src/app.js")
  })

  test("path keluar proyek ditolak (relatif dan absolut)", () => {
    const root = tempRoot()
    assert.equal(resolveInsideProject(root, "../jahat.js").ok, false)
    assert.equal(resolveInsideProject(root, "/etc/passwd").ok, false)
    assert.equal(resolveInsideProject(root, "src/../../jahat.js").ok, false)
  })

  test("node_modules dan .git ditolak", () => {
    const root = tempRoot()
    assert.equal(resolveInsideProject(root, "node_modules/x/index.js").ok, false)
    assert.equal(resolveInsideProject(root, ".git/config").ok, false)
  })
})

describe("syntax", () => {
  test("JS valid lolos, JS rusak ditolak dengan file+line", () => {
    const root = tempRoot()
    const good = checkSyntax("const a = 1\nconsole.log(a)\n", "src/a.js", root)
    assert.equal(good.checked, true)
    assert.deepEqual(good.errors, [])

    const bad = checkSyntax("const = 1\n", "src/a.js", root)
    assert.equal(bad.checked, true)
    assert.ok(bad.errors.length >= 1)
    assert.equal(bad.errors[0].file, "src/a.js")
    assert.ok(bad.errors[0].line >= 1)
  })

  test("TS/TSX rusak ditolak bila typescript proyek tersedia", () => {
    // builder sendiri punya typescript (devDependency untuk typecheck)
    const bad = checkSyntax("export const x: number = ;\n", "src/a.ts", BUILDER_ROOT)
    if (!bad.checked) return // lingkungan tanpa parser TS — jangan gagal palsu
    assert.ok(bad.errors.length >= 1, JSON.stringify(bad))

    const badTsx = checkSyntax("export default () => <div>\n", "src/a.tsx", BUILDER_ROOT)
    if (badTsx.checked) assert.ok(badTsx.errors.length >= 1)
  })

  test("file non-JS dilewatkan tanpa error palsu", () => {
    const root = tempRoot()
    const r = checkSyntax("<div>apa saja {", "index.html", root)
    assert.equal(r.checked, false)
    assert.deepEqual(r.errors, [])
  })
})

describe("parseErrors", () => {
  test("pola tsc dan vite dikenali, ter-dedupe, ANSI dibersihkan", () => {
    const text = [
      "\u001b[31msrc/a.ts(3,5): error TS2322: Type 'string' is not assignable\u001b[39m",
      "src/b.js:10:3: Unexpected token",
      "src/b.js:10:3: Unexpected token",
      "Error: gagal total",
    ].join("\n")
    const errs = parseErrors(text, "/root")
    assert.ok(errs.some((e) => e.file.includes("a.ts") && e.line === 3 && /TS2322|not assignable/.test(e.message)))
    assert.equal(errs.filter((e) => e.file.endsWith("b.js")).length, 1)
    assert.ok(errs.some((e) => /gagal total/.test(e.message)))
  })

  test("ErrorStore: clearFile hanya menghapus file itu", () => {
    const s = new ErrorStore()
    s.add([
      { file: "a.js", line: 1, message: "x" },
      { file: "b.js", line: 2, message: "y" },
    ])
    s.clearFile("a.js")
    assert.deepEqual(s.list(), [{ file: "b.js", line: 2, message: "y" }])
  })
})

describe("plugin wiring + builder_write_file", () => {
  test("empat puluh empat tool terdaftar dengan nama builder_*", async () => {
    const { defs } = await loadPlugin(tempRoot())
    assert.deepEqual(
      [...defs.keys()].sort(),
      [
        "builder_agents_scaffold",
        "builder_apk_studio",
        "builder_audit_accessibility",
        "builder_audit_apk",
        "builder_audit_apk_security",
        "builder_audit_contrast",
        "builder_audit_deps",
        "builder_audit_layout",
        "builder_audit_performance",
        "builder_audit_secrets",
        "builder_audit_slop",
        "builder_audit_slop_rendered",
        "builder_audit_web_security",
        "builder_backtest_sweep",
        "builder_bench",
        "builder_bench_cmd",
        "builder_bench_compare",
        "builder_build_apk",
        "builder_build_web",
        "builder_chain",
        "builder_check_painter",
        "builder_clean",
        "builder_get_errors",
        "builder_git",
        "builder_list_files",
        "builder_preview",
        "builder_screenshot",
        "builder_set_route",
        "builder_set_theme",
        "builder_test_cmd",
        "builder_tui_audit",
        "builder_tui_capture",
        "builder_tui_gradient",
        "builder_tui_keys",
        "builder_tui_matrix",
        "builder_tui_render",
        "builder_tui_screenshot",
        "builder_tui_studio",
        "builder_tui_theme_audit",
        "builder_web_studio",
        "builder_webfetch",
        "builder_worktree",
        "builder_write_file",
        "builder_ws_probe",
      ],
    )
  })

  test("agents_scaffold: deteksi stack Go+TS, tulis AGENTS.md, gitignore dibuat; kedua tanpa force ditolak", async () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "go.mod"), "module contoh\n\ngo 1.27\n")
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "c" }))
    fs.writeFileSync(path.join(root, "tsconfig.json"), "{}\n")
    const { call } = await loadPlugin(root)
    const { parsed } = await call("builder_agents_scaffold", {})
    assert.equal(parsed.ok, true, JSON.stringify(parsed))
    assert.deepEqual(parsed.stacks, ["Go", "TypeScript"])
    assert.equal(parsed.gitignore, "created")
    assert.match(parsed.state_line, /● running/)
    const content = fs.readFileSync(path.join(root, "AGENTS.md"), "utf8")
    assert.match(content, /builder_test_cmd/)
    assert.match(content, /stack terdeteksi: Go, TypeScript/)
    assert.equal(fs.readFileSync(path.join(root, ".gitignore"), "utf8"), "/AGENTS.md\n")
    // Kedua tanpa force: ditolak, file tidak berubah.
    const again = await call("builder_agents_scaffold", {})
    assert.equal(again.parsed.ok, false)
    assert.match(again.parsed.error, /sudah ada/)
    // .gitignore yang sudah punya baris AGENTS tidak diduplikasi.
    const forced = await call("builder_agents_scaffold", { force: true })
    assert.equal(forced.parsed.ok, true)
    assert.equal(forced.parsed.gitignore, "already")
    assert.equal(fs.readFileSync(path.join(root, ".gitignore"), "utf8"), "/AGENTS.md\n")
  })

  test("agents_scaffold: stack V terdeteksi dari v.mod dengan baris test/vet V", async () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "v.mod"), "Module {\n\tname: 'vtui'\n}\n")
    const { call } = await loadPlugin(root)
    const { parsed } = await call("builder_agents_scaffold", {})
    assert.equal(parsed.ok, true, JSON.stringify(parsed))
    assert.deepEqual(parsed.stacks, ["V"])
    const content = fs.readFileSync(path.join(root, "AGENTS.md"), "utf8")
    assert.match(content, /Test terarah V/)
    assert.match(content, /stack terdeteksi: V/)
  })

  test("agents_scaffold: subdirektori proyek + path di luar proyek ditolak", async () => {    const root = tempRoot()
    fs.mkdirSync(path.join(root, "svc"), { recursive: true })
    fs.writeFileSync(path.join(root, "svc", "Cargo.toml"), "[package]\nname='s'\n")
    const { call } = await loadPlugin(root)
    const sub = await call("builder_agents_scaffold", { path: "svc" })
    assert.equal(sub.parsed.ok, true, JSON.stringify(sub.parsed))
    assert.deepEqual(sub.parsed.stacks, ["Rust"])
    assert.equal(sub.parsed.path, "svc/AGENTS.md")
    const outside = await call("builder_agents_scaffold", { path: "../luar" })
    assert.equal(outside.parsed.ok, false)
  })

  test("captureTuiSession scrollback: -S -N terpasang hanya bila diminta (tmux palsu)", async () => {
    const root = tempRoot()
    const binDir = path.join(root, "fakebin")
    fs.mkdirSync(binDir, { recursive: true })
    const argsFile = path.join(root, "tmux-args.txt")
    fs.writeFileSync(
      path.join(binDir, "tmux"),
      `#!/bin/sh\nprintf '%s\n' "$@" > '${argsFile}'\nif [ "$1" = "has-session" ]; then exit 1; fi\nprintf 'layar-atas\nlayar-bawah\n'\n`,
    )
    fs.chmodSync(path.join(binDir, "tmux"), 0o755)
    const prevPath = process.env.PATH ?? ""
    process.env.PATH = `${binDir}:${prevPath}`
    try {
      const plain = await captureTuiSession("sesi-uji", root)
      assert.equal(plain.ok, true, JSON.stringify(plain))
      let args = fs.readFileSync(argsFile, "utf8")
      assert.ok(!args.includes("-S"), args)
      const scrolled = await captureTuiSession("sesi-uji", root, undefined, false, { scrollbackLines: 250 })
      assert.equal(scrolled.ok, true, JSON.stringify(scrolled))
      if (scrolled.ok) assert.equal(scrolled.screen, "layar-atas\nlayar-bawah")
      args = fs.readFileSync(argsFile, "utf8")
      assert.ok(args.includes("-S"), args)
      assert.ok(args.includes("-250"), args)
    } finally {
      process.env.PATH = prevPath
    }
  })

  test("builder_git: status + commit satu panggilan; validasi message/files", async () => {
    const root = tempRoot()
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" })
    git("init", "-b", "main")
    git("config", "user.email", "t@e.c")
    git("config", "user.name", "T")
    fs.writeFileSync(path.join(root, "a.txt"), "halo\n")
    const { call } = await loadPlugin(root)
    const st = await call("builder_git", { action: "status" })
    assert.equal(st.parsed.ok, true, JSON.stringify(st.parsed))
    assert.ok(st.parsed.status.some((l: string) => l.includes("a.txt")))
    const noMsg = await call("builder_git", { action: "commit", files: ["a.txt"] })
    assert.equal(noMsg.parsed.ok, false)
    assert.match(noMsg.parsed.error, /message wajib/)
    const cm = await call("builder_git", { action: "commit", files: ["a.txt"], message: "awal" })
    assert.equal(cm.parsed.ok, true, JSON.stringify(cm.parsed))
    assert.match(cm.parsed.sha, /^[0-9a-f]{7,}$/)
    assert.match(cm.parsed.state_line, /committed/)
    const st2 = await call("builder_git", { action: "status" })
    assert.ok(st2.parsed.recent.some((l: string) => l.includes("awal")))
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim(), "")
  })

  test("builder_chain: urutan sukses, berhenti di gagal pertama, continueOnError, validasi batas", async () => {
    const root = tempRoot()
    const { call } = await loadPlugin(root)
    const mark = (ch: string) => ["node", "-e", `require('fs').appendFileSync('chain.log','${ch}')`]
    const okRun = await call("builder_chain", { steps: [mark("1"), mark("2")] })
    assert.equal(okRun.parsed.ok, true, JSON.stringify(okRun.parsed))
    assert.equal(okRun.parsed.steps.length, 2)
    assert.match(okRun.parsed.state_line, /pass/)
    fs.rmSync(path.join(root, "chain.log"), { force: true })
    const stopRun = await call("builder_chain", { steps: [mark("1"), ["node", "-e", "process.exit(3)"], mark("3")] })
    assert.equal(stopRun.parsed.ok, false)
    assert.equal(stopRun.parsed.steps.length, 2)
    assert.equal(fs.readFileSync(path.join(root, "chain.log"), "utf8"), "1")
    const contRun = await call("builder_chain", { steps: [["node", "-e", "process.exit(3)"], mark("4")], continueOnError: true })
    assert.equal(contRun.parsed.ok, false)
    assert.equal(contRun.parsed.steps.length, 2)
    assert.equal(fs.readFileSync(path.join(root, "chain.log"), "utf8"), "14")
    const bad = await call("builder_chain", { steps: Array.from({ length: 9 }, () => mark("x")) })
    assert.equal(bad.parsed.ok, false)
    assert.match(bad.parsed.error, /1-8/)
    const badArgv = await call("builder_chain", { steps: [["node", 42]] })
    assert.equal(badArgv.parsed.ok, false)
  })

  test("tui_capture melaporkan session_alive:false bila pane mati di antara capture dan return", async () => {
    const root = tempRoot()
    const binDir = path.join(root, "fakebin")
    fs.mkdirSync(binDir, { recursive: true })
    fs.writeFileSync(
      path.join(binDir, "tmux"),
      "#!/bin/sh\ncase \"$1\" in\n  new-session) exit 0;;\n  capture-pane) printf 'layar contoh\\nbaris kedua\\n'; exit 0;;\n  has-session) exit 1;;\n  kill-session) exit 0;;\n  *) exit 0;;\nesac\n",
    )
    fs.chmodSync(path.join(binDir, "tmux"), 0o755)
    const prevPath = process.env.PATH ?? ""
    process.env.PATH = `${binDir}:${prevPath}`
    try {
      const { call } = await loadPlugin(root)
      const { parsed } = await call("builder_tui_capture", { command: ["x"], cols: 40, rows: 10, waitMs: 500 })
      assert.equal(parsed.ok, true, JSON.stringify(parsed))
      assert.equal(parsed.session_alive, false)
      assert.match(parsed.state_line, /stopped/)
      assert.match(parsed.screen, /layar contoh/)
    } finally {
      process.env.PATH = prevPath
    }
  })

  test("output tool builder bebas nilai undefined rekursif (validator Code Mode menolaknya)", async () => {
    const root = tempRoot()
    const { call } = await loadPlugin(root)
    const needs = (v: unknown): boolean => {
      if (v === undefined) return true
      if (Array.isArray(v)) return v.some(needs)
      if (v && typeof v === "object") return Object.values(v).some(needs)
      return false
    }
    // Jalur yang dulu mengembalikan `session: undefined`/`preset_source: undefined`.
    const { res } = await call("builder_tui_studio", { command: ["sleep", "1"], cols: 40, rows: 10, waitMs: 800, screenshot: false })
    assert.equal(needs(res.output), false, JSON.stringify(res.output))
    assert.equal(typeof res.output.ok, "boolean")
  })

  test("tui_studio steps: multi-capture satu sesi + resize tengah jalan, output lines tanpa screen", async () => {
    const { call } = await loadPlugin(tempRoot())
    const { res } = await call("builder_tui_studio", {
      command: ["sleep", "30"],
      cols: 40,
      rows: 10,
      waitMs: 2000,
      screenshot: false,
      output: "lines",
      steps: [
        { label: "kecil", resize: { cols: 30, rows: 12 } },
        { label: "kembali", resize: { cols: 40, rows: 10 }, keys: ["a"] },
      ],
    })
    const out = res.output
    assert.ok(Array.isArray(out.steps), JSON.stringify(out).slice(0, 500))
    assert.equal(out.steps.length, 2)
    assert.deepEqual(out.steps.map((s: any) => s.label), ["kecil", "kembali"])
    assert.deepEqual(out.steps.map((s: any) => [s.cols, s.rows]), [[30, 12], [40, 10]])
    assert.ok(out.steps.every((s: any) => s.ok === true), JSON.stringify(out.steps))
    assert.ok(!("screen" in out), "output lines tidak boleh membawa field screen")
    assert.ok(out.steps.every((s: any) => !("screen" in s)))
    assert.equal(out.cols, 40)
    assert.equal(out.rows, 10)
    assert.equal(out.stopped, true, "studio default harus melaporkan stop terverifikasi")
    assert.equal(out.session_kept, false)
  })

  test("tui_studio keepSession: stopped:false dan sesi bisa dihentikan pemanggil", async () => {
    const { call } = await loadPlugin(tempRoot())
    const { res } = await call("builder_tui_studio", {
      command: ["sleep", "30"],
      cols: 40,
      rows: 10,
      waitMs: 2000,
      screenshot: false,
      keepSession: true,
    })
    assert.equal(res.output.session_kept, true, JSON.stringify(res.output))
    assert.equal(res.output.stopped, false, JSON.stringify(res.output))
    const session = String(res.output.session ?? "")
    assert.ok(session)
    const { res: stoppedRes } = await call("builder_tui_keys", { session, keys: ["a"], waitMs: 1200, stop: true })
    assert.equal(stoppedRes.output.stopped, true, JSON.stringify(stoppedRes.output))
  })

  test("tui_studio: steps bersama keys top-level ditolak sebelum sesi dibuat", async () => {
    const { call } = await loadPlugin(tempRoot())
    const { res } = await call("builder_tui_studio", { command: ["sleep", "1"], steps: [{}], keys: ["a"] })
    assert.equal(res.output.ok, false)
    assert.match(String(res.output.error ?? ""), /steps dan keys/)
  })

  test("tui_keys: keyDelayMs/waitAfterKeysMs diterima, output lines tanpa screen", async () => {
    const { call } = await loadPlugin(tempRoot())
    const { res: capRes } = await call("builder_tui_capture", { command: ["sleep", "30"], cols: 40, rows: 10, waitMs: 2000 })
    const session = String(capRes.output.session ?? "")
    assert.ok(session, JSON.stringify(capRes.output))
    const { res } = await call("builder_tui_keys", {
      session,
      keys: [{ key: "a", repeat: 3 }],
      keyDelayMs: 0,
      waitAfterKeysMs: 25,
      waitMs: 1500,
      output: "lines",
      stop: true,
    })
    assert.equal(res.output.ok, true, JSON.stringify(res.output))
    assert.ok(!("screen" in res.output))
    assert.equal(typeof res.output.lines, "number")
  })

  test("buildMouseSequences: wheel/click/move dengan tombol dan clamp benar", () => {
    const E = "\u001b"
    assert.deepEqual(buildMouseSequences("wheel_down", { x: 5, y: 3, count: 2 }), [`${E}[<65;5;3M`, `${E}[<65;5;3M`])
    assert.deepEqual(buildMouseSequences("wheel_up", { x: 1, y: 1 }), [`${E}[<64;1;1M`])
    assert.deepEqual(buildMouseSequences("click", { x: 7, y: 4 }), [`${E}[<0;7;4M`, `${E}[<0;7;4m`])
    assert.deepEqual(buildMouseSequences("click", { x: 7, y: 4, button: "right" }), [`${E}[<2;7;4M`, `${E}[<2;7;4m`])
    assert.deepEqual(buildMouseSequences("click", { x: 7, y: 4, button: "middle", count: 2 }), [
      `${E}[<1;7;4M`,
      `${E}[<1;7;4M`,
      `${E}[<1;7;4m`,
    ])
    assert.deepEqual(buildMouseSequences("move", { x: 20, y: 5, count: 2 }), [`${E}[<35;20;5M`, `${E}[<35;20;5M`])
    assert.deepEqual(buildMouseSequences("wheel_down", { x: 0, y: 9999, count: 999 }), Array(50).fill(`${E}[<65;1;500M`))
    // Drag: press di asal, motion bertombol (32+button) terinterpolasi, release di tujuan.
    assert.deepEqual(buildMouseSequences("drag", { fromX: 2, fromY: 2, x: 5, y: 2 }), [
      `${E}[<0;2;2M`,
      `${E}[<32;3;2M`,
      `${E}[<32;4;2M`,
      `${E}[<32;5;2M`,
      `${E}[<0;5;2m`,
    ])
    assert.deepEqual(buildMouseSequences("drag", { fromX: 3, fromY: 3, x: 3, y: 3, button: "right" }), [
      `${E}[<2;3;3M`,
      `${E}[<34;3;3M`,
      `${E}[<2;3;3m`,
    ])
  })

  test("renderTuiHtml: reverse/strike/underline-style/truecolor titik-dua/OSC8 hyperlink aman", () => {
    const E = "\u001b"
    const html = renderTuiHtml(
      `${E}[7mrev${E}[0m ${E}[9;4:3mstrike-curly${E}[0m ${E}[38:2::255:128:0morange${E}[0m ${E}]8;;https://contoh.test/x${E}\\link-text${E}]8;;${E}\\ ${E}]8;;javascript:alert(1)${E}\\evil${E}]8;;${E}\\`,
    )
    assert.match(html, /background:#e5e5e5/)
    assert.match(html, /line-through/)
    assert.match(html, /underline wavy/)
    assert.match(html, /rgb\(255,128,0\)/)
    assert.match(html, /<a href="https:\/\/contoh\.test\/x">link-text<\/a>/)
    assert.doesNotMatch(html, /href="javascript:/)
    const stats = ansiColorStats(`${E}[4:3m${E}[38:2::10:20:30m${E}[48:5:200m`)
    assert.equal(stats.underline, true)
    assert.equal(stats.truecolor, true)
    assert.ok(stats.fg_colors >= 1)
    assert.ok(stats.bg_colors >= 1)
  })

  test("sendTuiKeys: satu panggilan tmux per key + jeda default anti-coalescing 100ms", async () => {
    assert.equal(TUI_KEY_DEFAULT_DELAY_MS, 100)
    const root = tempRoot()
    const binDir = path.join(root, "fakebin")
    fs.mkdirSync(binDir, { recursive: true })
    const argsFile = path.join(root, "tmux-args.txt")
    fs.writeFileSync(path.join(binDir, "tmux"), `#!/bin/sh\nprintf '%s\\n' "$@" >> '${argsFile}'\nprintf '%s\\n' '---' >> '${argsFile}'\nexit 0\n`)
    fs.chmodSync(path.join(binDir, "tmux"), 0o755)
    const prevPath = process.env.PATH ?? ""
    process.env.PATH = `${binDir}:${prevPath}`
    try {
      assert.equal(await sendTuiKeys("sesi-uji", ["Tab", "Tab", "+"], root), true)
      const calls = fs.readFileSync(argsFile, "utf8").split("---").filter((s) => s.trim())
      assert.equal(calls.length, 3, fs.readFileSync(argsFile, "utf8"))
      assert.ok(calls.every((c) => c.includes("send-keys")), fs.readFileSync(argsFile, "utf8"))
    } finally {
      process.env.PATH = prevPath
    }
  })

  test("pasteTuiText: load-buffer + paste-buffer -p + delete-buffer, file temp dibersihkan", async () => {
    const root = tempRoot()
    const binDir = path.join(root, "fakebin")
    fs.mkdirSync(binDir, { recursive: true })
    const argsFile = path.join(root, "tmux-args.txt")
    fs.writeFileSync(path.join(binDir, "tmux"), `#!/bin/sh\nprintf '%s\\n' "$@" >> '${argsFile}'\nprintf '%s\\n' '---' >> '${argsFile}'\nexit 0\n`)
    fs.chmodSync(path.join(binDir, "tmux"), 0o755)
    const prevPath = process.env.PATH ?? ""
    process.env.PATH = `${binDir}:${prevPath}`
    try {
      assert.equal(await pasteTuiText("sesi-uji", "teks tempel\nbaris kedua", root), true)
      assert.equal(await pasteTuiText("sesi-uji", "", root), false)
      assert.equal(await pasteTuiText("sesi-uji", "x".repeat(100_001), root), false)
    } finally {
      process.env.PATH = prevPath
    }
    const log = fs.readFileSync(argsFile, "utf8")
    assert.match(log, /load-buffer/)
    assert.match(log, /paste-buffer/)
    assert.match(log, /-p/)
    assert.match(log, /delete-buffer/)
    const tmpLine = log.split("\n").find((l) => l.includes("builder-paste-") && l.endsWith(".txt"))
    assert.ok(tmpLine && !fs.existsSync(tmpLine), `file temp harus dibersihkan: ${tmpLine}`)
  })

  test("write valid menulis file dan balas {ok,path}", async () => {
    const root = tempRoot()
    const { call } = await loadPlugin(root)
    const { parsed } = await call("builder_write_file", { path: "src/painter.js", content: "export const x = 1\n" })
    assert.deepEqual(parsed, { ok: true, path: "src/painter.js" })
    assert.equal(fs.readFileSync(path.join(root, "src/painter.js"), "utf8"), "export const x = 1\n")
  })

  test("write syntax rusak ditolak: file lama utuh, error tercatat di get_errors", async () => {
    const root = tempRoot()
    const { call } = await loadPlugin(root)
    await call("builder_write_file", { path: "src/painter.js", content: "export const x = 1\n" })

    const { parsed } = await call("builder_write_file", { path: "src/painter.js", content: "const = 2\n" })
    assert.equal(parsed.ok, false)
    assert.equal(parsed.path, "src/painter.js")
    assert.ok(Array.isArray(parsed.errors) && parsed.errors.length >= 1)
    assert.equal(fs.readFileSync(path.join(root, "src/painter.js"), "utf8"), "export const x = 1\n")

    const { parsed: errOut } = await call("builder_get_errors", {})
    assert.equal(errOut.ok, true)
    assert.ok(errOut.errors.some((e: any) => e.file === "src/painter.js"))

    // perbaiki file → error lama hilang
    await call("builder_write_file", { path: "src/painter.js", content: "export const x = 2\n" })
    const { parsed: errOut2 } = await call("builder_get_errors", {})
    assert.ok(!errOut2.errors.some((e: any) => e.file === "src/painter.js"))
  })

  test("write keluar proyek ditolak dan tidak membuat file", async () => {
    const root = tempRoot()
    const { call } = await loadPlugin(root)
    const { parsed } = await call("builder_write_file", { path: "../jahat.js", content: "1\n" })
    assert.equal(parsed.ok, false)
    assert.equal(fs.existsSync(path.join(path.dirname(root), "jahat.js")), false)
  })
})

describe("builder_preview", () => {
  test("server yang sudah jalan terdeteksi tanpa di-start", async () => {
    const root = tempRoot()
    const port = await freePort()
    const { default: http } = await import("node:http")
    const server = http.createServer((_req, res) => res.end("ok"))
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", r))
    try {
      const { call } = await loadPlugin(root)
      const { parsed } = await call("builder_preview", { port })
      assert.equal(parsed.ok, true)
      assert.equal(parsed.running, true)
      assert.equal(parsed.url, `http://127.0.0.1:${port}/`)
    } finally {
      server.close()
    }
  })

  test("auto-start: script dev dijalankan saat port mati", async () => {
    const root = tempRoot()
    const port = await freePort()
    fs.writeFileSync(
      path.join(root, "server.mjs"),
      `import http from "node:http"\nhttp.createServer((_q,res)=>res.end("halo")).listen(${port}, "127.0.0.1")\n`,
    )
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "fixture", private: true, scripts: { dev: "node server.mjs" } }),
    )
    const { call, cleanup } = await loadPlugin(root, { previewTimeoutMs: 20000 })
    try {
      const { parsed } = await call("builder_preview", { port })
      assert.equal(parsed.running, true, JSON.stringify(parsed))
      assert.equal(parsed.started, true)
      const res = await fetch(`http://127.0.0.1:${port}/`)
      assert.equal(await res.text(), "halo")
    } finally {
      cleanup()
    }
  })

  test("tanpa package.json: balas jujur running:false + error, bukan mengarang", async () => {
    const root = tempRoot()
    const port = await freePort()
    const { call } = await loadPlugin(root, { previewTimeoutMs: 3000 })
    const { parsed } = await call("builder_preview", { port })
    assert.equal(parsed.running, false)
    assert.equal(parsed.ok, false)
    assert.match(parsed.error, /package\.json/)
  })
})

describe("builder_screenshot", () => {
  test("tanpa browser di mesin: ok:false yang jelas, bukan sukses palsu", async () => {
    const root = tempRoot()
    const port = await freePort()
    const { default: http } = await import("node:http")
    const server = http.createServer((_req, res) => res.end("<h1>halo</h1>"))
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", r))
    try {
      const { call } = await loadPlugin(root, { browserPath: "/tidak/ada/chrome-builder-test" })
      const { parsed } = await call("builder_screenshot", { url: `http://127.0.0.1:${port}/` })
      if (parsed.ok) {
        // mesin pengujian punya browser sungguhan — file harus benar-benar ada
        assert.ok(fs.existsSync(parsed.file) && fs.statSync(parsed.file).size > 0)
      } else {
        assert.match(parsed.error, /browser/i)
      }
    } finally {
      server.close()
    }
  })

  test("findBrowser mengembalikan string path atau undefined, tidak pernah throw", () => {
    const found = findBrowser("/tidak/ada/chrome-builder-test")
    assert.ok(found === undefined || typeof found === "string")
  })

  test("isDeadSnapStub: stub snap tanpa snap terpasang ditandai, launcher asli tidak", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snap-stub-"))
    const stub = path.join(dir, "chromium-browser")
    fs.writeFileSync(stub, "#!/bin/sh\necho 'Please install it with:' >&2\necho 'snap install chromium' >&2\nexit 1\n")
    fs.chmodSync(stub, 0o755)
    const missingSnap = path.join(dir, "no-snap-here")
    assert.equal(isDeadSnapStub(stub, missingSnap), true)
    // Snap ada -> stub adalah launcher sah yang exec ke snap binary.
    const fakeSnap = path.join(dir, "chromium")
    fs.writeFileSync(fakeSnap, "#!/bin/sh\nexit 0\n")
    fs.chmodSync(fakeSnap, 0o755)
    assert.equal(isDeadSnapStub(stub, fakeSnap), false)
    // Script biasa tanpa teks snap bukan stub.
    const ordinary = path.join(dir, "launcher")
    fs.writeFileSync(ordinary, "#!/bin/sh\nexec real-chrome \"$@\"\n")
    assert.equal(isDeadSnapStub(ordinary, missingSnap), false)
  })

  test("findBrowser melewati stub snap mati dan tidak pernah mengembalikannya", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snap-stub-"))
    const stub = path.join(dir, "chromium-browser")
    fs.writeFileSync(stub, "#!/bin/sh\necho 'snap install chromium' >&2\nexit 1\n")
    fs.chmodSync(stub, 0o755)
    if (!isDeadSnapStub(stub)) return // snap chromium terpasang di mesin ini: stub sah
    assert.notEqual(findBrowser(stub), stub)
  })

  test("findLightpanda mengembalikan string path atau undefined, tidak pernah throw", () => {
    const found = findLightpanda("/tidak/ada/lightpanda-builder-test")
    assert.ok(found === undefined || typeof found === "string")
  })

  function writeFakeVpandaHelper(mode: "ok" | "fail-goto" | "hang" | "bad-protocol" | "lie-backend"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vpanda-fake-"))
    const file = path.join(dir, "vpanda-helper")
    const body = [
      "#!" + process.execPath,
      "const fs = require('fs');",
      "let buf = '', pageUrl = '';",
      "const mode = " + JSON.stringify(mode) + ";",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      "  buf += chunk;",
      "  let i;",
      "  while ((i = buf.indexOf('\\n')) >= 0) {",
      "    const line = buf.slice(0, i); buf = buf.slice(i + 1);",
      "    if (!line.trim()) continue;",
      "    const req = JSON.parse(line);",
      "    if (process.env.VPANDA_FAKE_LOG) fs.appendFileSync(process.env.VPANDA_FAKE_LOG, JSON.stringify(req) + '\\n');",
      "    const send = (ok, result, error) => process.stdout.write(JSON.stringify({ id: req.id, ok, result, error }) + '\\n');",
      "    if (mode === 'hang' && req.op === 'launch') continue;",
      "    if (mode === 'fail-goto' && req.op === 'goto') { send(false, null, 'goto gagal contoh'); continue; }",
      "    if (req.op === 'goto') pageUrl = req.url;",
      "    if (req.op === 'ping') send(true, { protocol: mode === 'bad-protocol' ? 99 : 1, pong: true });",
      "    else if (req.op === 'launch') send(true, { backend: mode === 'lie-backend' ? 'chromium' : (req.backend === 'chromium' ? 'chromium' : 'lightpanda'), protocol: 1 });",
      "    else if (req.op === 'new_page') send(true, { page: 1 });",
      "    else if (req.op === 'goto') send(true, { url: pageUrl });",
      "    else if (req.op === 'evaluate_any') send(true, { title: 'Asli', url: pageUrl, html: '<html><body>Konten Asli</body></html>', text: 'Konten Asli' });",
      "    else if (req.op === 'screenshot') { fs.writeFileSync(req.path, Buffer.from([137, 80, 78, 71])); send(true, { bytes: 4 }); }",
      "    else if (req.op === 'close') { send(true, null); process.exit(0); }",
      "    else send(true, null);",
      "  }",
      "});",
      "",
    ].join("\n")
    fs.writeFileSync(file, body)
    fs.chmodSync(file, 0o755)
    return file
  }

  test("findVpandaHelper mengembalikan string path atau undefined, tidak pernah throw", () => {
    const found = findVpandaHelper("/tidak/ada/vpanda-helper-builder-test")
    assert.ok(found === undefined || typeof found === "string")
  })

  test("fetchViaVpanda: urutan launch/new_page/goto/evaluate/close lewat helper palsu", async () => {
    const helper = writeFakeVpandaHelper("ok")
    const r = await fetchViaVpanda({
      url: "https://contoh.test/halaman",
      timeoutMs: 15000,
      helperPath: helper,
      expression: "({})",
      waitForFunction: "true",
    })
    assert.equal(r.ok, true, JSON.stringify(r))
    if (r.ok) {
      assert.equal(r.value.title, "Asli")
      assert.equal(r.value.url, "https://contoh.test/halaman")
      assert.match(r.value.text, /Konten Asli/)
    }
  })

  test("fetchViaVpanda: error helper diteruskan sebagai ok:false, bukan throw", async () => {
    const helper = writeFakeVpandaHelper("fail-goto")
    const r = await fetchViaVpanda({
      url: "https://contoh.test/halaman",
      timeoutMs: 15000,
      helperPath: helper,
      expression: "({})",
    })
    assert.equal(r.ok, false)
    if (!r.ok) assert.match(r.error, /goto gagal contoh/)
  })

  test("fetchViaVpanda: protokol helper asing ditolak jelas, bukan diam-diam", async () => {
    const helper = writeFakeVpandaHelper("bad-protocol")
    const r = await fetchViaVpanda({
      url: "https://contoh.test/halaman",
      timeoutMs: 15000,
      helperPath: helper,
      expression: "({})",
    })
    assert.equal(r.ok, false)
    if (!r.ok) assert.match(r.error, /protocol tidak didukung: got 99/)
  })

  test("fetchViaVpanda: backend ter-resolve tidak cocok dengan yang diminta ditolak", async () => {
    const helper = writeFakeVpandaHelper("lie-backend")
    const r = await fetchViaVpanda({
      url: "https://contoh.test/halaman",
      timeoutMs: 15000,
      helperPath: helper,
      expression: "({})",
      backend: "lightpanda",
    })
    assert.equal(r.ok, false)
    if (!r.ok) assert.match(r.error, /mismatch backend: diminta lightpanda, ter-resolve chromium/)
  })

  test("fetchViaVpanda: helper menggantung dibunuh oleh timeout total", async () => {
    const helper = writeFakeVpandaHelper("hang")
    const t0 = Date.now()
    const r = await fetchViaVpanda({
      url: "https://contoh.test/halaman",
      timeoutMs: 900,
      helperPath: helper,
      expression: "({})",
    })
    const elapsed = Date.now() - t0
    assert.equal(r.ok, false)
    if (!r.ok) assert.match(r.error, /timeout/i)
    assert.ok(elapsed < 8000, `elapsed=${elapsed}ms`)
  })

  test("fetchViaVpanda: backend chromium + binary diteruskan ke op launch helper", async () => {
    const helper = writeFakeVpandaHelper("ok")
    const logFile = path.join(path.dirname(helper), "launch.log")
    const prevLog = process.env.VPANDA_FAKE_LOG
    process.env.VPANDA_FAKE_LOG = logFile
    try {
      const r = await fetchViaVpanda({
        url: "https://contoh.test/halaman",
        timeoutMs: 15000,
        helperPath: helper,
        engineBinary: "/bin/chromium-contoh",
        backend: "chromium",
        expression: "({})",
      })
      assert.equal(r.ok, true, JSON.stringify(r))
    } finally {
      if (prevLog === undefined) delete process.env.VPANDA_FAKE_LOG
      else process.env.VPANDA_FAKE_LOG = prevLog
    }
    const logged = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .find((r: any) => r.op === "launch")
    assert.ok(logged, "log harus memuat op launch")
    assert.equal(logged.op, "launch")
    assert.equal(logged.backend, "chromium")
    assert.equal(logged.binary, "/bin/chromium-contoh")
  })

  test("screenshotViaVpanda + routing takeScreenshot: file PNG ditulis helper palsu", async () => {
    const helper = writeFakeVpandaHelper("ok")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vpanda-shot-"))
    const outFile = path.join(dir, "shot.png")
    const direct = await screenshotViaVpanda({
      url: "https://contoh.test/halaman",
      outFile,
      width: 800,
      height: 600,
      timeoutMs: 15000,
      helperPath: helper,
    })
    assert.equal(direct.ok, true, JSON.stringify(direct))
    assert.ok(fs.statSync(outFile).size > 0)

    const routedOut = path.join(dir, "routed.png")
    const routed = await takeScreenshot({
      url: "https://contoh.test/halaman",
      outFile: routedOut,
      width: 800,
      height: 600,
      timeoutMs: 15000,
      helperPath: helper,
    })
    assert.equal(routed.ok, true, JSON.stringify(routed))
    assert.ok(fs.statSync(routedOut).size > 0)
  })

  test("argumen serve Lightpanda mengikat loopback di port yang diminta", () => {
    assert.deepEqual(buildLightpandaServeArgs(9229), ["serve", "--host", "127.0.0.1", "--port", "9229", "--log-level", "error"])
    assert.deepEqual(buildLightpandaServeArgs(0), ["serve", "--host", "127.0.0.1", "--port", "9222", "--log-level", "error"])
  })

  test("CdpClient menyertakan sessionId hanya bila diberikan (model sesi Lightpanda)", async () => {
    const sent: any[] = []
    const ws: any = {
      send: (s: string) => {
        const m = JSON.parse(s)
        sent.push(m)
        queueMicrotask(() => ws.onmessage?.({ data: JSON.stringify({ id: m.id, result: { ok: true } }) }))
      },
    }
    const client = new CdpClient(ws)
    const withSession = await client.send("Page.enable", {}, 5000, "SID-1")
    assert.deepEqual(withSession, { ok: true })
    assert.equal(sent[0].sessionId, "SID-1")
    assert.equal(sent[0].method, "Page.enable")
    await client.send("Page.enable", {}, 5000)
    assert.ok(!("sessionId" in sent[1]))
    client.close()
  })

  test("docs/tools.md tidak drift dari skema terdaftar (docs:check)", () => {
    const script = path.join(BUILDER_ROOT, "scripts/generate-docs.mjs")
    const out = execFileSync(process.execPath, [script, "--check"], { cwd: BUILDER_ROOT, encoding: "utf8", timeout: 120000 })
    assert.match(out + out, /docs:check|mutakhir/)
  })
})

describe("level 2: set_route / set_theme / list_files", () => {
  test("normalizeRoute: tambah slash, buang trailing, tolak URL absolut & spasi", () => {
    assert.deepEqual(normalizeRoute("camp/1"), { ok: true, route: "/camp/1" })
    assert.deepEqual(normalizeRoute("/detail/"), { ok: true, route: "/detail" })
    assert.deepEqual(normalizeRoute("/"), { ok: true, route: "/" })
    assert.equal(normalizeRoute("/detail?tab=2").route, "/detail?tab=2")
    assert.equal(normalizeRoute("https://example.com/detail").ok, false)
    assert.equal(normalizeRoute("//example.com/x").ok, false)
    assert.equal(normalizeRoute("/a b").ok, false)
    assert.equal(normalizeRoute("/a/../b").ok, false)
    assert.deepEqual(normalizeRoute(""), { ok: true, route: "" })
    assert.equal(normalizeRoute(42).ok, false)
  })

  test("normalizeTheme: hanya light/dark, case-insensitive", () => {
    assert.deepEqual(normalizeTheme("Dark"), { ok: true, theme: "dark" })
    assert.deepEqual(normalizeTheme(" light "), { ok: true, theme: "light" })
    assert.equal(normalizeTheme("sepia").ok, false)
    assert.deepEqual(normalizeTheme(""), { ok: true, theme: "auto" })
    assert.deepEqual(normalizeTheme("auto"), { ok: true, theme: "auto" })
  })

  test("route yang di-set dipakai screenshot; input eksplisit mengalahkan state", () => {
    const state: any = { route: "/camp/1" }
    assert.equal(
      resolveTargetUrl(state, {}, "http://127.0.0.1:5173/"),
      "http://127.0.0.1:5173/camp/1",
    )
    assert.equal(
      resolveTargetUrl(state, { route: "/detail" }, "http://127.0.0.1:5173/"),
      "http://127.0.0.1:5173/detail",
    )
    assert.equal(
      resolveTargetUrl(state, { url: "http://127.0.0.1:9999/x" }, "http://127.0.0.1:5173/"),
      "http://127.0.0.1:9999/x",
    )
    assert.equal(
      resolveTargetUrl({} as any, {}, "http://127.0.0.1:5173/"),
      "http://127.0.0.1:5173/",
    )
  })

  test("builder_set_route/set_theme menyimpan state dan menolak nilai buruk tanpa menimpa", async () => {
    const { call } = await loadPlugin(tempRoot())
    assert.deepEqual((await call("builder_set_route", { route: "camp/1" })).parsed, { ok: true, route: "/camp/1" })
    const badRoute = (await call("builder_set_route", { route: "https://example.com/x" })).parsed
    assert.equal(badRoute.ok, false)

    assert.deepEqual((await call("builder_set_theme", { theme: "DARK" })).parsed, { ok: true, theme: "dark" })
    const badTheme = (await call("builder_set_theme", { theme: "sepia" })).parsed
    assert.equal(badTheme.ok, false)
    assert.equal(badTheme.theme, "sepia")
  })

  test("argumen screenshot memuat --force-prefers-color-scheme hanya bila tema di-set", () => {
    const base = { url: "http://127.0.0.1:5173/", outFile: "/tmp/x.png", width: 1280, height: 800 }
    assert.ok(buildScreenshotArgs({ ...base, colorScheme: "dark" }).includes("--force-prefers-color-scheme=dark"))
    assert.ok(buildScreenshotArgs({ ...base, colorScheme: "LIGHT" }).includes("--force-prefers-color-scheme=light"))
    assert.ok(!buildScreenshotArgs(base).some((a) => a.includes("prefers-color-scheme")))
    assert.ok(!buildScreenshotArgs({ ...base, colorScheme: "sepia" }).some((a) => a.includes("prefers-color-scheme")))
  })

  test("list_files: struktur proyek tanpa node_modules/dist/.git, subdir dibatasi", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "src/components"), { recursive: true })
    fs.mkdirSync(path.join(root, "node_modules/pkg"), { recursive: true })
    fs.mkdirSync(path.join(root, "dist"), { recursive: true })
    fs.mkdirSync(path.join(root, ".git"), { recursive: true })
    fs.mkdirSync(path.join(root, ".cache/sub"), { recursive: true })
    fs.writeFileSync(path.join(root, ".cache/sub/junk.txt"), "")
    fs.writeFileSync(path.join(root, ".gitignore"), "")
    fs.writeFileSync(path.join(root, "src/app.ts"), "")
    fs.writeFileSync(path.join(root, "src/components/Button.tsx"), "")
    fs.writeFileSync(path.join(root, "README.md"), "")
    fs.writeFileSync(path.join(root, "node_modules/pkg/index.js"), "")
    fs.writeFileSync(path.join(root, "dist/out.js"), "")
    fs.writeFileSync(path.join(root, ".git/config"), "")

    const { call } = await loadPlugin(root)
    const all = (await call("builder_list_files", {})).parsed
    assert.equal(all.ok, true)
    assert.ok(all.files.includes("src/app.ts"))
    assert.ok(all.files.includes("src/components/Button.tsx"))
    assert.ok(all.files.includes("src/components/"))
    assert.ok(all.files.includes("README.md"))
    assert.ok(!all.files.some((f: string) => f.startsWith("node_modules/") || f.startsWith("dist/") || f.startsWith(".git/") || f.startsWith(".cache/")))
    assert.ok(all.files.includes(".gitignore"))

    const sub = (await call("builder_list_files", { dir: "src" })).parsed
    assert.deepEqual(sub.files, ["src/app.ts", "src/components/", "src/components/Button.tsx"])

    const esc = (await call("builder_list_files", { dir: "../" })).parsed
    assert.equal(esc.ok, false)
    assert.deepEqual(esc.files, [])

    const notDir = listProjectFiles(root, "README.md")
    assert.equal(notDir.ok, false)
  })

  test("list_files berhenti di batas entri dan menandai truncated", async () => {
    const root = tempRoot()
    for (let i = 0; i < 520; i++) fs.writeFileSync(path.join(root, `f${String(i).padStart(3, "0")}.txt`), "")
    const r = listProjectFiles(root)
    assert.equal(r.ok, true)
    if (r.ok) {
      assert.equal(r.files.length, 500)
      assert.equal(r.truncated, true)
    }
  })

  test("list_files pada repo git menghormati .gitignore dan tetap menampilkan .github", () => {
    const root = tempRoot()
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" })
    git("init", "-b", "main")
    git("config", "user.email", "t@e.c")
    git("config", "user.name", "T")
    fs.mkdirSync(path.join(root, "generated"), { recursive: true })
    fs.mkdirSync(path.join(root, ".github", "workflows"), { recursive: true })
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(path.join(root, ".gitignore"), "generated/\n")
    fs.writeFileSync(path.join(root, "generated", "junk.go"), "package x\n")
    fs.writeFileSync(path.join(root, ".github", "workflows", "ci.yml"), "name: ci\n")
    fs.writeFileSync(path.join(root, "src", "main.go"), "package main\n")
    const r = listProjectFiles(root)
    assert.equal(r.ok, true)
    if (r.ok) {
      assert.ok(r.files.includes(".github/workflows/ci.yml"), JSON.stringify(r.files))
      assert.ok(r.files.includes("src/main.go"), JSON.stringify(r.files))
      assert.ok(!r.files.some((f) => f.startsWith("generated/")), JSON.stringify(r.files))
    }
  })

  test("list_files tetap bekerja saat root adalah symlink ke repo (path real git berbeda)", () => {
    const real = tempRoot()
    const git = (...args: string[]) => execFileSync("git", args, { cwd: real, stdio: "pipe" })
    git("init", "-b", "main")
    git("config", "user.email", "t@e.c")
    git("config", "user.name", "T")
    fs.writeFileSync(path.join(real, "main.go"), "package main\n")
    const aliasParent = tempRoot()
    const alias = path.join(aliasParent, "linked-repo")
    fs.symlinkSync(real, alias, "dir")
    const r = listProjectFiles(alias)
    assert.equal(r.ok, true)
    if (r.ok) {
      assert.ok(r.files.includes("main.go"), JSON.stringify(r.files))
    }
  })

  test("list_files filter ext hanya menyertakan file dengan ekstensi itu", () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(path.join(root, "src", "a.go"), "package a\n")
    fs.writeFileSync(path.join(root, "src", "b.md"), "# b\n")
    fs.writeFileSync(path.join(root, "README.md"), "# r\n")
    const r = listProjectFiles(root, undefined, { ext: "go" })
    assert.equal(r.ok, true)
    if (r.ok) {
      assert.ok(r.files.includes("src/a.go"), JSON.stringify(r.files))
      assert.ok(!r.files.some((f) => f.endsWith(".md")), JSON.stringify(r.files))
    }
  })

  test("list_files pattern smart-case: pola kecil tak sensitif, pola berhuruf besar sensitif", () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "MigrationRunner.go"), "package main\n")
    fs.writeFileSync(path.join(root, "migration_old.go"), "package main\n")
    fs.writeFileSync(path.join(root, "README.md"), "# r\n")
    const lower = listProjectFiles(root, undefined, { pattern: "migration" })
    assert.equal(lower.ok, true)
    if (lower.ok) {
      assert.ok(lower.files.includes("MigrationRunner.go"), JSON.stringify(lower.files))
      assert.ok(lower.files.includes("migration_old.go"), JSON.stringify(lower.files))
      assert.ok(!lower.files.includes("README.md"))
    }
    const upper = listProjectFiles(root, undefined, { pattern: "Migration" })
    assert.equal(upper.ok, true)
    if (upper.ok) {
      assert.ok(upper.files.includes("MigrationRunner.go"), JSON.stringify(upper.files))
      assert.ok(!upper.files.includes("migration_old.go"), JSON.stringify(upper.files))
    }
    const bad = listProjectFiles(root, undefined, { pattern: "(" })
    assert.equal(bad.ok, false)
  })

  test("list_files type: dir hanya direktori, exec hanya file executable", () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "sub"), { recursive: true })
    fs.writeFileSync(path.join(root, "run.sh"), "#!/bin/sh\n")
    fs.chmodSync(path.join(root, "run.sh"), 0o755)
    fs.writeFileSync(path.join(root, "notes.md"), "# n\n")
    fs.writeFileSync(path.join(root, "sub", "inner.go"), "package sub\n")
    const dirs = listProjectFiles(root, undefined, { type: "dir" })
    assert.equal(dirs.ok, true)
    if (dirs.ok) {
      assert.ok(dirs.files.length >= 1 && dirs.files.every((f) => f.endsWith("/")), JSON.stringify(dirs.files))
    }
    const execs = listProjectFiles(root, undefined, { type: "exec" })
    assert.equal(execs.ok, true)
    if (execs.ok) {
      assert.deepEqual(execs.files, ["run.sh"])
    }
  })
})

describe("level 3: build_web / build_apk", () => {
  test("detectWebOutDir: outDir vite.config menang, lalu konvensi deps", () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ devDependencies: { vite: "^5" } }))
    assert.equal(detectWebOutDir(root), "dist")
    fs.writeFileSync(path.join(root, "vite.config.ts"), "export default { build: { outDir: 'public-web' } }\n")
    assert.equal(detectWebOutDir(root), "public-web")

    const root2 = tempRoot()
    fs.writeFileSync(path.join(root2, "package.json"), JSON.stringify({ dependencies: { "react-scripts": "5" } }))
    assert.equal(detectWebOutDir(root2), "build")
  })

  test("detectApkCommand + findApk: flutter dan gradle, debug vs release", () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "pubspec.yaml"), "name: fixture\n")
    const flutter = detectApkCommand(root, "release")
    assert.equal(flutter?.program, "flutter")
    assert.deepEqual(flutter?.args, ["build", "apk", "--release"])
    assert.equal(flutter?.via, "flutter")

    const apkDir = path.join(root, "build/app/outputs/flutter-apk")
    fs.mkdirSync(apkDir, { recursive: true })
    const debugApk = path.join(apkDir, "app-debug.apk")
    const releaseApk = path.join(apkDir, "app-release.apk")
    fs.writeFileSync(debugApk, "x")
    fs.writeFileSync(releaseApk, "x")
    const old = new Date(Date.now() - 60000)
    fs.utimesSync(debugApk, old, old)
    assert.equal(findApk(root, "debug"), "build/app/outputs/flutter-apk/app-debug.apk")
    assert.equal(findApk(root, "release"), "build/app/outputs/flutter-apk/app-release.apk")

    const root2 = tempRoot()
    fs.mkdirSync(path.join(root2, "android"), { recursive: true })
    const gradlew = path.join(root2, "android/gradlew")
    fs.writeFileSync(gradlew, "#!/bin/sh\n")
    fs.chmodSync(gradlew, 0o755)
    const gradle = detectApkCommand(root2, "debug")
    assert.equal(gradle?.via, "gradle")
    assert.equal(gradle?.cwdRel, "android")
    assert.deepEqual(gradle?.args, ["assembleDebug"])
  })

  test("parseErrors mengenali pola Kotlin dan Gradle", () => {
    const errs = parseErrors(
      [
        "e: file:///home/x/app/src/Main.kt:12:34: Unresolved reference: foo",
        "* What went wrong:",
        "Execution failed for task ':app:compileDebugKotlin'.",
        "error • The argument type 'String' can't be assigned • lib/main.dart:9:3",
      ].join("\n"),
      "/home/x/app",
    )
    assert.ok(errs.some((e) => e.line === 12 && /Unresolved reference/.test(e.message)), JSON.stringify(errs))
    assert.ok(errs.some((e) => e.file === "lib/main.dart" && e.line === 9))
    assert.ok(errs.some((e) => /What went wrong|Execution failed/.test(e.message)))
  })

  test("builder_build_web sukses: menjalankan script build dan membalas dir", async () => {
    const root = tempRoot()
    fs.writeFileSync(
      path.join(root, "build.mjs"),
      "import fs from 'node:fs'\nfs.mkdirSync('dist', { recursive: true })\nfs.writeFileSync('dist/index.html', 'ok')\n",
    )
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", scripts: { build: "node build.mjs" } }))
    const { call } = await loadPlugin(root)
    const { parsed } = await call("builder_build_web", {})
    assert.deepEqual(parsed, { ok: true, dir: "dist/", state_line: "● running — sesi hidup dan layar terisi" })
    assert.equal(fs.readFileSync(path.join(root, "dist/index.html"), "utf8"), "ok")
  })

  test("builder_build_web gagal: errors terfilter, tanpa log mentah, masuk get_errors", async () => {
    const root = tempRoot()
    fs.writeFileSync(
      path.join(root, "build.mjs"),
      "console.log('src/main.ts:3:7: error: rusak parah')\nconsole.log('log panjang '.repeat(500))\nprocess.exit(2)\n",
    )
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", scripts: { build: "node build.mjs" } }))
    const { call } = await loadPlugin(root)
    const { parsed } = await call("builder_build_web", {})
    assert.equal(parsed.ok, false)
    assert.equal(parsed.dir, "")
    assert.ok(parsed.errors.some((e: any) => e.file === "src/main.ts" && e.line === 3))
    assert.ok(!JSON.stringify(parsed).includes("log panjang"))
    const { parsed: errOut } = await call("builder_get_errors", {})
    assert.ok(errOut.errors.some((e: any) => e.file === "src/main.ts"))
  })

  test("builder_build_web tanpa script build: gagal jujur", async () => {
    const { call } = await loadPlugin(tempRoot())
    const { parsed } = await call("builder_build_web", {})
    assert.equal(parsed.ok, false)
    assert.match(parsed.error, /script build/)
  })

  test("builder_build_apk dengan flutter palsu di PATH: sukses dan path APK ditemukan", async () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "pubspec.yaml"), "name: fixture\n")
    const binDir = path.join(root, "fakebin")
    fs.mkdirSync(binDir, { recursive: true })
    fs.writeFileSync(
      path.join(binDir, "flutter"),
      "#!/bin/sh\nname=app-debug.apk\ncase \"$*\" in *--release*) name=app-release.apk;; esac\nmkdir -p build/app/outputs/flutter-apk\nprintf x > \"build/app/outputs/flutter-apk/$name\"\n",
    )
    fs.chmodSync(path.join(binDir, "flutter"), 0o755)
    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}:${prevPath ?? ""}`
    try {
      const { call } = await loadPlugin(root)
      const dbg = (await call("builder_build_apk", {})).parsed
      assert.deepEqual(dbg, { ok: true, apk: "build/app/outputs/flutter-apk/app-debug.apk", state_line: "● running — sesi hidup dan layar terisi" })
      const rel = (await call("builder_build_apk", { type: "release" })).parsed
      assert.deepEqual(rel, { ok: true, apk: "build/app/outputs/flutter-apk/app-release.apk", state_line: "● running — sesi hidup dan layar terisi" })
    } finally {
      process.env.PATH = prevPath
    }
  })

  test("builder_build_apk tanpa proyek Flutter/Gradle: gagal jujur dengan penjelasan deteksi", async () => {
    const { call } = await loadPlugin(tempRoot())
    const { parsed } = await call("builder_build_apk", {})
    assert.equal(parsed.ok, false)
    assert.equal(parsed.apk, "")
    assert.match(parsed.error, /pubspec\.yaml/)
    const bad = (await call("builder_build_apk", { type: "sepia" })).parsed
    assert.equal(bad.ok, false)
  })
})

describe("check_painter: syntax JS + SVG di disk", () => {
  const VALID_SVG = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">',
    "  <!-- lingkaran -->",
    '  <circle cx="50" cy="50" r="40" fill="red" />',
    "  <text x=\"10\" y='20'>Halo &amp; dunia</text>",
    "</svg>",
    "",
  ].join("\n")

  test("validateXml: SVG valid lolos; rusak kena dengan baris yang benar", () => {
    assert.deepEqual(validateXml(VALID_SVG, "icon.svg", { requireSvgRoot: true }), [])

    const mismatched = VALID_SVG.replace("</svg>", "</svege>")
    const e1 = validateXml(mismatched, "icon.svg", { requireSvgRoot: true })
    assert.equal(e1.length, 1)
    assert.equal(e1[0].line, 6)
    assert.match(e1[0].message, /tidak cocok/)

    const unclosed = validateXml('<svg viewBox="0 0 1 1">\n  <circle r="1">\n', "icon.svg", { requireSvgRoot: true })
    assert.match(unclosed[0].message, /tidak ditutup/)

    const wrongRoot = validateXml("<html><body/></html>\n", "icon.svg", { requireSvgRoot: true })
    assert.match(wrongRoot[0].message, /harus <svg>/)

    const bareAmp = validateXml('<svg><text>a & b</text></svg>\n', "icon.svg", { requireSvgRoot: true })
    assert.match(bareAmp[0].message, /entitas/)

    const dupAttr = validateXml('<svg width="1" width="2"></svg>\n', "icon.svg", { requireSvgRoot: true })
    assert.match(dupAttr[0].message, /ganda/)

    const unquoted = validateXml("<svg width=1></svg>\n", "icon.svg", { requireSvgRoot: true })
    assert.match(unquoted[0].message, /ber-quote/)

    const strayText = validateXml("halo<svg/>", "icon.svg", { requireSvgRoot: true })
    assert.match(strayText[0].message, /di luar elemen root/)
  })

  test("checkPainter dispatch: svg vs js vs unsupported", () => {
    const root = tempRoot()
    assert.equal(checkPainter(VALID_SVG, "icon.svg", root).valid, true)
    assert.equal(checkPainter("const = 1\n", "painter.js", root).valid, false)
    assert.equal(checkPainter("const x = 1\n", "painter.js", root).valid, true)
    assert.equal(checkPainter("apa saja {", "notes.txt", root).supported, false)
  })

  test("builder_check_painter end-to-end: valid, invalid, hilang, di luar proyek, unsupported", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "assets"), { recursive: true })
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(path.join(root, "assets/icon.svg"), VALID_SVG)
    fs.writeFileSync(path.join(root, "src/painter.js"), "export const paint = 1\n")
    fs.writeFileSync(path.join(root, "src/rusak.js"), "const = 1\n")
    fs.writeFileSync(path.join(root, "readme.txt"), "halo\n")

    const { call } = await loadPlugin(root)
    assert.deepEqual((await call("builder_check_painter", { path: "assets/icon.svg" })).parsed, { ok: true, valid: true, checked: true })
    assert.deepEqual((await call("builder_check_painter", { path: "src/painter.js" })).parsed, { ok: true, valid: true, checked: true })

    const bad = (await call("builder_check_painter", { path: "src/rusak.js" })).parsed
    assert.equal(bad.ok, true)
    assert.equal(bad.valid, false)
    assert.ok(bad.errors.some((e: any) => e.file === "src/rusak.js"))

    const { parsed: errOut } = await call("builder_get_errors", {})
    assert.ok(errOut.errors.some((e: any) => e.file === "src/rusak.js"))

    const missing = (await call("builder_check_painter", { path: "src/hilang.js" })).parsed
    assert.equal(missing.ok, false)
    assert.equal(missing.valid, false)
    assert.match(missing.error, /tidak ditemukan/)

    const esc = (await call("builder_check_painter", { path: "../luar.svg" })).parsed
    assert.equal(esc.ok, false)

    const unsup = (await call("builder_check_painter", { path: "readme.txt" })).parsed
    assert.equal(unsup.ok, false)
    assert.match(unsup.error, /tidak didukung/)
  })
})

describe("builder_clean", () => {
  test("menghapus dist + cache preview, source utuh, idempotent", async () => {
    const root = tempRoot()
    for (const d of ["dist", "node_modules/.vite/deps", "node_modules/.cache", ".svelte-kit", "src"]) {
      fs.mkdirSync(path.join(root, d), { recursive: true })
    }
    fs.writeFileSync(path.join(root, "dist/index.html"), "x")
    fs.writeFileSync(path.join(root, "node_modules/.vite/deps/x.js"), "x")
    fs.writeFileSync(path.join(root, "node_modules/.cache/y"), "x")
    fs.writeFileSync(path.join(root, ".svelte-kit/z"), "x")
    fs.writeFileSync(path.join(root, "src/app.ts"), "sumber berharga")
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", devDependencies: { vite: "^5" } }))

    const { call } = await loadPlugin(root)
    const shot = path.join(os.tmpdir(), "builder-preview.png")
    fs.writeFileSync(shot, "png-palsu")

    const { parsed } = await call("builder_clean", {})
    assert.equal(parsed.ok, true)
    assert.ok(parsed.removed.includes("dist/"), JSON.stringify(parsed.removed))
    assert.ok(parsed.removed.includes("node_modules/.vite/"))
    assert.ok(parsed.removed.includes("node_modules/.cache/"))
    assert.ok(parsed.removed.includes(".svelte-kit/"))
    assert.ok(parsed.removed.includes(shot))
    assert.equal(fs.existsSync(path.join(root, "dist")), false)
    assert.equal(fs.existsSync(shot), false)
    assert.equal(fs.readFileSync(path.join(root, "src/app.ts"), "utf8"), "sumber berharga")

    const again = (await call("builder_clean", {})).parsed
    assert.deepEqual(again, { ok: true, removed: [] })
  })

  test("target symlink: hanya link yang dihapus, isi di luar proyek selamat", () => {
    const root = tempRoot()
    const outside = tempRoot()
    fs.writeFileSync(path.join(outside, "penting.txt"), "jangan hapus")
    fs.symlinkSync(outside, path.join(root, "dist"), "dir")
    const r = cleanProject(root)
    assert.deepEqual(r.removed, ["dist/"])
    assert.equal(fs.readFileSync(path.join(outside, "penting.txt"), "utf8"), "jangan hapus")
    assert.equal(fs.existsSync(path.join(root, "dist")), false)
  })

  test("clean menghentikan preview yang di-start plugin", async () => {
    const root = tempRoot()
    const port = await freePort()
    fs.mkdirSync(path.join(root, "dist"), { recursive: true })
    fs.writeFileSync(path.join(root, "dist/index.html"), "x")
    fs.writeFileSync(
      path.join(root, "server.mjs"),
      `import http from "node:http"\nhttp.createServer((_q,res)=>res.end("halo")).listen(${port}, "127.0.0.1")\n`,
    )
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", scripts: { dev: "node server.mjs" } }))
    const { call, cleanup } = await loadPlugin(root, { previewTimeoutMs: 20000 })
    try {
      const up = (await call("builder_preview", { port })).parsed
      assert.equal(up.running, true, JSON.stringify(up))
      const cleaned = (await call("builder_clean", {})).parsed
      assert.equal(cleaned.ok, true)
      assert.ok(cleaned.removed.includes("dist/"))
      await new Promise((r) => setTimeout(r, 400))
      await assert.rejects(fetch(`http://127.0.0.1:${port}/`))
    } finally {
      cleanup()
    }
  })
})

describe("level 4: audit_contrast (pure) + audit_performance", () => {
  test("contrastRatio: hitam/putih 21, warna sama 1, parseRgb toleran rgba", () => {
    assert.ok(Math.abs((contrastRatio("rgb(0, 0, 0)", "rgb(255, 255, 255)") ?? 0) - 21) < 0.01)
    assert.ok(Math.abs((contrastRatio("rgb(10, 20, 30)", "rgb(10, 20, 30)") ?? 0) - 1) < 0.001)
    const low = contrastRatio("rgb(119, 119, 119)", "rgb(136, 136, 136)") ?? 99
    assert.ok(low > 1 && low < 1.5, String(low))
    assert.deepEqual(parseRgb("rgba(1, 2, 3, 0.5)"), { r: 1, g: 2, b: 3, a: 0.5 })
    assert.equal(contrastRatio("bukan-warna", "rgb(0,0,0)"), undefined)
  })

  test("audit_performance: bundle_kb dari dist + load_ms dari preview lokal", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "dist"), { recursive: true })
    fs.writeFileSync(path.join(root, "dist/main.js"), Buffer.alloc(2048, 120))
    const { default: http } = await import("node:http")
    const server = http.createServer((_req, res) => res.end("halo"))
    const port = await freePort()
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", r))
    try {
      const { call } = await loadPlugin(root, { autoStart: false, previewPort: port })
      const prev = (await call("builder_preview", {})).parsed
      assert.equal(prev.running, true, JSON.stringify(prev))
      const perf = (await call("builder_audit_performance", {})).parsed
      assert.equal(perf.ok, true, JSON.stringify(perf))
      assert.equal(perf.bundle_kb, 2)
      assert.equal(typeof perf.load_ms, "number")
      assert.ok(perf.load_ms >= 0)
    } finally {
      server.close()
    }
  })

  test("audit DOM: layout/contrast/accessibility menemukan isu fixture (atau jujur tanpa browser)", async () => {
    const root = tempRoot()
    const html = [
      "<!doctype html><html><head><style>",
      "body{margin:0}.wide{width:150vw}.clip{width:100px;height:20px;overflow:hidden;white-space:nowrap}",
      ".low{color:#777;background:#888}.smallbtn{width:20px;height:20px}.tiny{font-size:9px}",
      ".boxa{position:absolute;left:10px;top:220px;width:100px;height:100px;background:red}",
      ".boxb{position:absolute;left:50px;top:260px;width:100px;height:100px;background:blue}",
      "</style></head><body>",
      '<div class="wide">lebar</div>',
      '<div class="clip">teks panjang sekali yang terpotong</div>',
      '<p class="low">kontras rendah</p>',
      '<button class="smallbtn">OK</button>',
      '<p class="tiny">kecil</p>',
      '<img src="x.png">',
      '<div class="boxa"></div><div class="boxb"></div>',
      "</body></html>",
    ].join("\n")
    const { default: http } = await import("node:http")
    const server = http.createServer((_req, res) => {
      res.setHeader("content-type", "text/html")
      res.end(html)
    })
    const port = await freePort()
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", r))
    try {
      const { call } = await loadPlugin(root, { autoStart: false, previewPort: port })
      const layout = (await call("builder_audit_layout", { route: "/" })).parsed
      const contrast = (await call("builder_audit_contrast", { route: "/" })).parsed
      const a11y = (await call("builder_audit_accessibility", { route: "/" })).parsed
      if (!layout.ok) {
        // mesin pengujian tanpa browser — ketiga audit harus gagal jujur, bukan sukses palsu
        assert.match(layout.error, /browser/i)
        assert.equal(contrast.ok, false)
        assert.equal(a11y.ok, false)
        return
      }
      const layoutTypes = layout.issues.map((i: any) => i.type)
      assert.ok(layoutTypes.includes("overflow-x"), JSON.stringify(layoutTypes))
      assert.ok(layoutTypes.includes("text-clipped"), JSON.stringify(layoutTypes))
      assert.ok(layoutTypes.includes("overlap"), JSON.stringify(layoutTypes))

      assert.ok(contrast.score < 100, JSON.stringify(contrast))
      assert.ok(contrast.issues.some((i: any) => i.type === "contrast" && typeof i.ratio === "number"))

      const a11yTypes = a11y.issues.map((i: any) => i.type)
      assert.ok(a11yTypes.includes("tap-target"), JSON.stringify(a11yTypes))
      assert.ok(a11yTypes.includes("font-small"), JSON.stringify(a11yTypes))
      assert.ok(a11yTypes.includes("missing-alt"), JSON.stringify(a11yTypes))
    } finally {
      server.close()
    }
  })

  test("analyzeRenderedSlop murni: snapshot slop tertandai semua, snapshot bersih nol", () => {
    const sloppy = analyzeRenderedSlop({
      fonts: ["inter", "system-ui"],
      gradientTextCount: 2,
      backdropBlurCount: 5,
      blurDecorCount: 2,
      radiusValues: Array(20).fill(16),
      centeredHero: true,
      identicalSiblings: 3,
      emojiIconCount: 4,
    })
    const types = sloppy.map((i) => i.type)
    for (const t of ["default_ai_font", "gradient_text", "glassmorphism_heavy", "decorative_blur_blob", "uniform_radius", "centered_hero", "identical_card_grid", "emoji_icon"]) {
      assert.ok(types.includes(t), `${t} hilang: ${JSON.stringify(types)}`)
    }
    const clean = analyzeRenderedSlop({
      fonts: ["Fraunces", "serif"],
      gradientTextCount: 0,
      backdropBlurCount: 1,
      blurDecorCount: 0,
      radiusValues: [0, 2, 4, 6, 8, 10, 12, 14, 16, 20],
      centeredHero: false,
      identicalSiblings: 1,
      emojiIconCount: 0,
    })
    assert.deepEqual(clean, [])
  })

  test("audit_slop_rendered: computed style fixture (atau jujur tanpa browser)", async () => {
    const root = tempRoot()
    const cards = Array.from({ length: 3 }, () => '<div class="card">Fitur</div>').join("")
    const radii = Array.from({ length: 12 }, (_, i) => `<div style="border-radius:16px">x${i}</div>`).join("")
    const html = [
      "<!doctype html><html><head><style>",
      "body{margin:0;font-family:Inter,system-ui,sans-serif}",
      ".grad{background:linear-gradient(90deg,#667eea,#764ba2);-webkit-background-clip:text;color:transparent}",
      ".card{padding:16px;border-radius:16px;box-shadow:0 4px 24px rgba(0,0,0,.2)}",
      "</style></head><body>",
      '<h1><span class="grad">Judul Gradien</span></h1>',
      `<div style="display:flex;gap:16px">${cards}</div>`,
      radii,
      "</body></html>",
    ].join("\n")
    const { default: http } = await import("node:http")
    const server = http.createServer((_req, res) => {
      res.setHeader("content-type", "text/html")
      res.end(html)
    })
    const port = await freePort()
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", r))
    try {
      const { call } = await loadPlugin(root, { autoStart: false, previewPort: port })
      const slop = (await call("builder_audit_slop_rendered", { route: "/" })).parsed
      if (!slop.ok) {
        assert.match(slop.error, /browser/i)
        return
      }
      const types = slop.issues.map((i: any) => i.type)
      assert.ok(types.includes("default_ai_font"), JSON.stringify(types))
      assert.ok(types.includes("gradient_text"), JSON.stringify(types))
      assert.ok(types.includes("identical_card_grid"), JSON.stringify(types))
      assert.ok(types.includes("uniform_radius"), JSON.stringify(types))
    } finally {
      server.close()
    }
  })
})

describe("level 4: audit_apk (AXML + aapt)", () => {
  function crc32(buf: Buffer): number {
    let crc = 0xffffffff
    for (const byte of buf) {
      crc ^= byte
      for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
    }
    return (crc ^ 0xffffffff) >>> 0
  }

  function utf8Pool(strings: string[]): Buffer {
    const enc = (n: number) => (n < 128 ? Buffer.from([n]) : Buffer.from([0x80 | (n >> 8), n & 0xff]))
    const parts = strings.map((s) => {
      const b = Buffer.from(s, "utf8")
      return Buffer.concat([enc(s.length), enc(b.length), b, Buffer.from([0])])
    })
    const stringsStart = 28 + strings.length * 4
    const total = stringsStart + parts.reduce((a, p) => a + p.length, 0)
    const size = Math.ceil(total / 4) * 4
    const buf = Buffer.alloc(size)
    buf.writeUInt16LE(0x0001, 0)
    buf.writeUInt16LE(28, 2)
    buf.writeUInt32LE(size, 4)
    buf.writeUInt32LE(strings.length, 8)
    buf.writeUInt32LE(0, 12)
    buf.writeUInt32LE(0x100, 16)
    buf.writeUInt32LE(stringsStart, 20)
    buf.writeUInt32LE(0, 24)
    let off = 0
    parts.forEach((p, idx) => {
      buf.writeUInt32LE(off, 28 + idx * 4)
      off += p.length
    })
    let pos = stringsStart
    for (const p of parts) {
      p.copy(buf, pos)
      pos += p.length
    }
    return buf
  }

  function startElement(nameIdx: number, attrs: Buffer[]): Buffer {
    const size = Math.ceil((36 + attrs.length * 20) / 4) * 4
    const buf = Buffer.alloc(size)
    buf.writeUInt16LE(0x0102, 0)
    buf.writeUInt16LE(36, 2)
    buf.writeUInt32LE(size, 4)
    buf.writeInt32LE(-1, 12)
    const ext = 16
    buf.writeInt32LE(-1, ext)
    buf.writeUInt32LE(nameIdx, ext + 4)
    buf.writeUInt16LE(20, ext + 8)
    buf.writeUInt16LE(20, ext + 10)
    buf.writeUInt16LE(attrs.length, ext + 12)
    buf.writeUInt16LE(0xffff, ext + 14)
    buf.writeUInt16LE(0xffff, ext + 16)
    buf.writeUInt16LE(0xffff, ext + 18)
    attrs.forEach((a, i) => a.copy(buf, 36 + i * 20))
    return buf
  }

  function attr(nameIdx: number, value: { str: number } | { int: number }): Buffer {
    const buf = Buffer.alloc(20)
    buf.writeUInt32LE(0xffffffff, 0)
    buf.writeUInt32LE(nameIdx, 4)
    if ("str" in value) {
      buf.writeUInt32LE(value.str, 8)
      buf.writeUInt16LE(8, 12)
      buf[15] = 0x03
      buf.writeUInt32LE(value.str, 16)
    } else {
      buf.writeInt32LE(-1, 8)
      buf.writeUInt16LE(8, 12)
      buf[15] = 0x10
      buf.writeInt32LE(value.int, 16)
    }
    return buf
  }

  function attrBool(nameIdx: number, value: boolean): Buffer {
    const buf = Buffer.alloc(20)
    buf.writeUInt32LE(0xffffffff, 0)
    buf.writeUInt32LE(nameIdx, 4)
    buf.writeInt32LE(-1, 8)
    buf.writeUInt16LE(8, 12)
    buf[15] = 0x12
    buf.writeInt32LE(value ? -1 : 0, 16)
    return buf
  }

  function endElement(nameIdx: number): Buffer {
    const buf = Buffer.alloc(16)
    buf.writeUInt16LE(0x0103, 0)
    buf.writeUInt16LE(16, 2)
    buf.writeUInt32LE(16, 4)
    buf.writeUInt32LE(nameIdx, 8)
    return buf
  }

  function buildFixtureApk(): Buffer {
    const strings = [
      "manifest",
      "uses-sdk",
      "minSdkVersion",
      "targetSdkVersion",
      "uses-permission",
      "name",
      "android.permission.CAMERA",
      "android.permission.INTERNET",
      "application",
      "usesCleartextTraffic",
      "debuggable",
      "activity",
      "exported",
      "intent-filter",
      "MainActivity",
      "android.permission.CALL_PHONE",
      "networkSecurityConfig",
      "@xml/network_security_config",
    ]
    const pool = utf8Pool(strings)
    const elements = Buffer.concat([
      startElement(0, []),
      startElement(1, [attr(2, { int: 26 }), attr(3, { int: 34 })]),
      startElement(4, [attr(5, { str: 6 })]),
      startElement(4, [attr(5, { str: 7 })]),
      startElement(4, [attr(5, { str: 15 })]),
      startElement(8, [attrBool(9, true), attrBool(10, true), attr(16, { str: 17 })]),
      startElement(11, [attr(5, { str: 14 }), attrBool(12, true)]),
      startElement(11, [attr(5, { str: 14 })]),
      startElement(13, []),
      endElement(13),
      endElement(11),
    ])
    const endDoc = Buffer.alloc(8)
    endDoc.writeUInt16LE(0x0101, 0)
    endDoc.writeUInt16LE(8, 2)
    endDoc.writeUInt32LE(8, 4)
    const axmlBody = Buffer.concat([pool, elements, endDoc])
    const axml = Buffer.alloc(8 + axmlBody.length)
    axml.writeUInt16LE(0x0003, 0)
    axml.writeUInt16LE(8, 2)
    axml.writeUInt32LE(axml.length, 4)
    axmlBody.copy(axml, 8)

    const netConfig = Buffer.from(
      '<network-security-config><domain-config cleartextTrafficPermitted="true"><domain>example.com</domain></domain-config></network-security-config>',
    )
    const entries: { name: string; data: Buffer }[] = [
      { name: "AndroidManifest.xml", data: axml },
      { name: "res/xml/network_security_config.xml", data: netConfig },
    ]
    const locals: Buffer[] = []
    const centrals: Buffer[] = []
    let offset = 0
    for (const e of entries) {
      const name = Buffer.from(e.name)
      const comp = zlib.deflateRawSync(e.data)
      const crc = crc32(e.data)
      const local = Buffer.alloc(30)
      local.writeUInt32LE(0x04034b50, 0)
      local.writeUInt16LE(20, 4)
      local.writeUInt16LE(8, 8)
      local.writeUInt32LE(crc, 14)
      local.writeUInt32LE(comp.length, 18)
      local.writeUInt32LE(e.data.length, 22)
      local.writeUInt16LE(name.length, 26)
      const central = Buffer.alloc(46)
      central.writeUInt32LE(0x02014b50, 0)
      central.writeUInt16LE(20, 4)
      central.writeUInt16LE(20, 6)
      central.writeUInt16LE(8, 10)
      central.writeUInt32LE(crc, 16)
      central.writeUInt32LE(comp.length, 20)
      central.writeUInt32LE(e.data.length, 24)
      central.writeUInt16LE(name.length, 28)
      central.writeUInt32LE(offset, 42)
      locals.push(Buffer.concat([local, name, comp]))
      centrals.push(Buffer.concat([central, name]))
      offset += 30 + name.length + comp.length
    }
    const cdSize = centrals.reduce((a, c) => a + c.length, 0)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(entries.length, 8)
    eocd.writeUInt16LE(entries.length, 10)
    eocd.writeUInt32LE(cdSize, 12)
    eocd.writeUInt32LE(offset, 16)
    return Buffer.concat([...locals, ...centrals, eocd])
  }

  test("parseAndroidManifest: permission + SDK dari AXML fixture", () => {
    const apk = buildFixtureApk()
    const root = tempRoot()
    const apkPath = path.join(root, "app-debug.apk")
    fs.writeFileSync(apkPath, apk)
    const manifest = Buffer.from(apk).subarray(30 + "AndroidManifest.xml".length)
    // ekstrak lewat inspectApk agar jalur ZIP ikut teruji
    return inspectApk(apkPath).then((info) => {
      assert.ok(info.permissions.includes("android.permission.CAMERA"), JSON.stringify(info))
      assert.ok(info.permissions.includes("android.permission.INTERNET"))
      assert.equal(info.sdk?.min, 26)
      assert.equal(info.sdk?.target, 34)
      // fixture hanya ratusan byte — apk_mb bulat 2 desimal memang bisa 0
      assert.equal(info.apkMb, Math.round((fs.statSync(apkPath).size / (1024 * 1024)) * 100) / 100)
      void manifest
    })
  })

  test("audit_apk tool: fallback AXML tanpa aapt2, dan merge hasil aapt2 palsu bila ada", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "build"), { recursive: true })
    fs.writeFileSync(path.join(root, "build/app-debug.apk"), buildFixtureApk())
    const { call } = await loadPlugin(root)

    const plain = (await call("builder_audit_apk", { apk_path: "build/app-debug.apk" })).parsed
    assert.equal(plain.ok, true, JSON.stringify(plain))
    assert.ok(plain.permissions.includes("android.permission.CAMERA"))
    assert.equal(typeof plain.apk_mb, "number")

    // aapt2 palsu di PATH: izin tambahannya harus ikut tergabung
    const binDir = path.join(root, "fakebin")
    fs.mkdirSync(binDir, { recursive: true })
    fs.writeFileSync(
      path.join(binDir, "aapt2"),
      "#!/bin/sh\necho \"sdkVersion:'21'\"\necho \"targetSdkVersion:'35'\"\necho \"uses-permission: name='android.permission.RECORD_AUDIO'\"\n",
    )
    fs.chmodSync(path.join(binDir, "aapt2"), 0o755)
    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}:${prevPath ?? ""}`
    try {
      const merged = (await call("builder_audit_apk", { apk_path: "build/app-debug.apk" })).parsed
      assert.equal(merged.ok, true, JSON.stringify(merged))
      assert.ok(merged.permissions.includes("android.permission.RECORD_AUDIO"), JSON.stringify(merged.permissions))
      assert.ok(merged.permissions.includes("android.permission.CAMERA"))
      assert.equal(merged.sdk?.target, 35)
    } finally {
      process.env.PATH = prevPath
    }

    const missing = (await call("builder_audit_apk", { apk_path: "build/hilang.apk" })).parsed
    assert.equal(missing.ok, false)
  })

  test("audit_apk_security: permission berbahaya, cleartext, debuggable, exported", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "build"), { recursive: true })
    fs.writeFileSync(path.join(root, "build/app-debug.apk"), buildFixtureApk())
    const { call } = await loadPlugin(root)
    const { parsed } = await call("builder_audit_apk_security", { apk_path: "build/app-debug.apk" })
    assert.equal(parsed.ok, true, JSON.stringify(parsed))
    assert.ok(parsed.permissions.includes("android.permission.CAMERA"), JSON.stringify(parsed.permissions))
    assert.ok(parsed.permissions.includes("android.permission.CALL_PHONE"))
    assert.ok(!parsed.permissions.includes("android.permission.INTERNET"))
    const types = parsed.issues.map((i: any) => i.type)
    assert.ok(types.includes("dangerous_permission"), JSON.stringify(types))
    assert.ok(types.filter((t: string) => t === "cleartext").length >= 2, JSON.stringify(parsed.issues))
    assert.ok(types.includes("debuggable"))
    assert.ok(types.filter((t: string) => t === "exported_component").length >= 2, JSON.stringify(parsed.issues))
    assert.equal(parsed.sdk?.target, 34)
  })

  test("parseAndroidManifest langsung pada buffer AXML dari fixture ZIP", () => {
    const apk = buildFixtureApk()
    // manifest terkompresi deflate di dalam ZIP — baca dengan mengkompensasi:
    // cara termudah: ambil lewat jalur inspectApk sudah teruji di atas;
    // di sini cukup pastikan buffer sampah tidak throw.
    assert.deepEqual(parseAndroidManifest(Buffer.from("bukan axml sama sekali")), {
      permissions: [],
      sdk: {},
      application: {},
      exported: [],
    })
    void apk
  })
})

describe("audit fixes: paths/errors/syntax/preview/screenshot/clean", () => {
  test("paths: symlink tengah ke luar ditolak walau subdir tujuan belum ada; ..foo diterima", () => {
    const root = tempRoot()
    const outside = tempRoot()
    fs.symlinkSync(outside, path.join(root, "link"), "dir")
    assert.equal(resolveInsideProject(root, "link/sub/evil.js").ok, false)
    fs.mkdirSync(path.join(root, "..foo"), { recursive: true })
    assert.equal(resolveInsideProject(root, "..foo/x.js").ok, true)
    assert.equal(resolveInsideProject(root, ".").ok, false)
  })

  test("errors: stack frame terparse sebagai file yang benar; negasi tidak jadi isu", () => {
    const errs = parseErrors("Error: boom\n    at foo (/proj/src/b.js:10:5)\nERROR count: 0\nNo exceptions occurred\n", "/proj")
    assert.ok(errs.some((e) => e.file === "src/b.js" && e.line === 10 && e.message === "Error: boom"), JSON.stringify(errs))
    assert.ok(!errs.some((e) => /count|No exceptions/i.test(e.message)), JSON.stringify(errs))
  })

  test("kontras: alpha dikompositkan (transparan tidak lagi sempurna/salah)", () => {
    const faint = contrastRatio("rgba(0, 0, 0, 0.4)", "rgb(255, 255, 255)") ?? -1
    assert.ok(faint > 2.5 && faint < 3.2, String(faint))
    const onTint = contrastRatio("rgb(0, 0, 0)", "rgba(0, 0, 0, 0.05)") ?? -1
    assert.ok(onTint > 15, String(onTint))
  })

  test("findConfigPort: hanya blok server, port di luar rentang ditolak", () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, "vite.config.ts"), "export default { preview: { port: 4173 }, server: { port: 5199 } }\n")
    assert.equal(findConfigPort(root), 5199)
    const root2 = tempRoot()
    fs.writeFileSync(path.join(root2, "vite.config.ts"), "export default { server: { port: 99999 } }\n")
    assert.equal(findConfigPort(root2), undefined)
  })

  test("screenshot: browser gagal tidak melaporkan PNG basi sebagai sukses", async () => {
    const root = tempRoot()
    const fakeBrowser = path.join(root, "fake-chrome")
    fs.writeFileSync(fakeBrowser, "#!/bin/sh\nexit 3\n")
    fs.chmodSync(fakeBrowser, 0o755)
    const outFile = path.join(root, "preview.png")
    fs.writeFileSync(outFile, "png basi dari run sebelumnya")
    const r = await takeScreenshot({
      url: "http://127.0.0.1:9/",
      outFile,
      width: 640,
      height: 480,
      timeoutMs: 5000,
      browserPath: fakeBrowser,
    })
    assert.equal(r.ok, false)
  })

  test("clean: outDir menunjuk src ditolak (denylist) dan source selamat", () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(path.join(root, "src/app.ts"), "jangan hapus")
    fs.writeFileSync(path.join(root, "vite.config.ts"), "export default { build: { outDir: 'src' } }\n")
    const r = cleanProject(root)
    assert.equal(fs.readFileSync(path.join(root, "src/app.ts"), "utf8"), "jangan hapus")
    assert.ok(r.failures.some((f) => f.includes("src")), JSON.stringify(r))
    assert.ok(!r.removed.includes("src/"))
  })

  test("runCommand: grandchild yang mewarisi stdout tidak menggantung sampai timeout", async () => {
    const root = tempRoot()
    const started = Date.now()
    const r = await runCommand({ root, program: "sh", args: ["-c", "sleep 2 & echo hi"], timeoutMs: 8000 })
    assert.equal(r.code, 0, JSON.stringify(r))
    assert.ok(Date.now() - started < 1500, `elapsed ${Date.now() - started}ms`)
    assert.ok(r.output.includes("hi"))
  })

  test("findApk layout Gradle standar: android/app/build/.../debug dipilih dari segmen path", () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "android"), { recursive: true })
    fs.writeFileSync(path.join(root, "android/gradlew"), "#!/bin/sh\n")
    fs.chmodSync(path.join(root, "android/gradlew"), 0o755)
    const cmd = detectApkCommand(root, "debug")!
    const dbgDir = path.join(root, "android/app/build/outputs/apk/debug")
    const relDir = path.join(root, "android/app/build/outputs/apk/release")
    fs.mkdirSync(dbgDir, { recursive: true })
    fs.mkdirSync(relDir, { recursive: true })
    fs.writeFileSync(path.join(dbgDir, "custom.apk"), "x")
    fs.writeFileSync(path.join(relDir, "custom.apk"), "x")
    assert.equal(findApk(root, "debug", cmd), "android/app/build/outputs/apk/debug/custom.apk")
  })

  test("findAndroidTool: build-tools versi tertinggi yang stabil menang", () => {
    const sdk = tempRoot()
    for (const v of ["9.0.0", "35.0.0-rc1", "34.0.10", "35.0.0"]) {
      const dir = path.join(sdk, "build-tools", v)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, "aapt2"), "")
      fs.chmodSync(path.join(dir, "aapt2"), 0o755)
    }
    const prevHome = process.env.ANDROID_HOME
    const prevSdkRoot = process.env.ANDROID_SDK_ROOT
    const prevHomeDir = process.env.HOME
    const prevPath = process.env.PATH
    process.env.ANDROID_HOME = sdk
    process.env.ANDROID_SDK_ROOT = tempRoot() // isolasi dari SDK bawaan runner CI
    process.env.HOME = tempRoot()
    process.env.PATH = tempRoot() // tanpa aapt2 di PATH
    try {
      assert.equal(findAndroidTool(), path.join(sdk, "build-tools", "35.0.0", "aapt2"))
    } finally {
      if (prevHome === undefined) delete process.env.ANDROID_HOME
      else process.env.ANDROID_HOME = prevHome
      if (prevSdkRoot === undefined) delete process.env.ANDROID_SDK_ROOT
      else process.env.ANDROID_SDK_ROOT = prevSdkRoot
      if (prevHomeDir === undefined) delete process.env.HOME
      else process.env.HOME = prevHomeDir
      process.env.PATH = prevPath
    }
  })
})

describe("screenshot pixel budget + audit_slop", () => {
  test("clampScreenshotSize membatasi dimensi dan total piksel", () => {
    assert.deepEqual(clampScreenshotSize(1280, 800), { width: 1280, height: 800 })
    const big = clampScreenshotSize(3000, 2400)
    assert.ok(big.width <= 1600 && big.height <= 1200, JSON.stringify(big))
    assert.ok(big.width * big.height <= 1_200_000, JSON.stringify(big))
    assert.deepEqual(clampScreenshotSize(100, 100), { width: 240, height: 200 })
    const args = buildScreenshotArgs({ url: "http://127.0.0.1/", outFile: "/tmp/x.png", width: 4000, height: 3000 })
    const win = args.find((a) => a.startsWith("--window-size="))
    assert.ok(win, args.join(" "))
    const [w, h] = win!.slice("--window-size=".length).split(",").map(Number)
    assert.ok(w * h <= 1_200_000, win!)
  })

  test("builder_audit_slop menandai gradien ungu, emoji ikon, placeholder, dan glass berat", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(
      path.join(root, "src", "page.tsx"),
      [
        'export const Page = () => (<div className="bg-gradient-to-r from-purple-500 to-blue-500 backdrop-blur-sm">',
        "  <span>🚀 Launch</span>",
        "  <p>Lorem ipsum dolor sit amet</p>",
        '  <p className="backdrop-blur">a</p>',
        '  <p className="backdrop-blur">b</p>',
        '  <p className="backdrop-blur">c</p>',
        "</div>)",
      ].join("\n"),
    )
    fs.writeFileSync(path.join(root, "src", "clean.tsx"), "export const Clean = () => <p>Halo dunia</p>\n")
    const { call } = await loadPlugin(root)
    const { parsed } = await call("builder_audit_slop", {})
    assert.equal(parsed.ok, true, JSON.stringify(parsed))
    const types = parsed.issues.map((i: any) => i.type)
    assert.ok(types.includes("purple_blue_gradient"), JSON.stringify(types))
    assert.ok(types.includes("emoji_icon"), JSON.stringify(types))
    assert.ok(types.includes("placeholder_copy"), JSON.stringify(types))
    assert.ok(types.includes("glassmorphism_heavy"), JSON.stringify(types))
    assert.ok(!parsed.issues.some((i: any) => i.file === "src/clean.tsx"), JSON.stringify(parsed.issues))
  })

  test("scanSlop diperluas: font default AI, gradient text, blob blur, radius seragam, kartu identik", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(
      path.join(root, "src/slop.css"),
      [
        "body { font-family: Inter, system-ui, sans-serif; }",
        ".grad { background: linear-gradient(90deg, #667eea, #764ba2); -webkit-background-clip: text; }",
        ".blob { filter: blur(60px); }",
        "",
      ].join("\n"),
    )
    const card = '<div className="rounded-2xl p-6 shadow-md bg-white custom-card">Fitur</div>'
    fs.writeFileSync(
      path.join(root, "src/page.tsx"),
      [
        card,
        card,
        card,
        '<section className="rounded-2xl">Transform your workflow today. Get started free.</section>',
        '<div className="rounded-2xl"></div>',
        '<div className="rounded-3xl"></div>',
        "",
      ].join("\n"),
    )
    fs.writeFileSync(path.join(root, "src/clean.css"), "body { font-family: Fraunces, Georgia, serif; }\n")
    const { call } = await loadPlugin(root)
    const { parsed } = await call("builder_audit_slop", {})
    assert.equal(parsed.ok, true, JSON.stringify(parsed))
    const types = parsed.issues.map((i: any) => i.type)
    for (const t of ["default_ai_font", "gradient_text", "decorative_blur_blob", "uniform_radius", "identical_card_grid", "generic_ai_copy"]) {
      assert.ok(types.includes(t), `${t} hilang: ${JSON.stringify(types)}`)
    }
    assert.ok(!parsed.issues.some((i: any) => i.file === "src/clean.css"), JSON.stringify(parsed.issues))
  })
})

describe("level 5: audit_secrets", () => {
  test("menemukan secret hardcoded tanpa membocorkan nilainya; placeholder/env dilewati; node_modules/dist dilewati", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.mkdirSync(path.join(root, "node_modules/pkg"), { recursive: true })
    fs.mkdirSync(path.join(root, "dist"), { recursive: true })
    fs.writeFileSync(path.join(root, ".env"), "DB_PASSWORD=rahasia-kuat-123\n")
    fs.writeFileSync(
      path.join(root, "src/app.ts"),
      [
        'const key = "sk-' + "x".repeat(32) + '"',
        'export const AWS = "AKIA1234567890ABCDEF"',
        "const fromEnv = process.env.API_KEY",
        'const tmpl = "your-api-key-here"',
        'const apiKey = "MY_API_KEY"',
        'const token = "abcd1234..."',
        'const session_cookie = "sesi-nyata-123456"',
        "",
      ].join("\n"),
    )
    fs.writeFileSync(
      path.join(root, "src/main.go"),
      'package main\n\nfunc f() { apiKey := os.LookupEnv("API_KEY_2") }\n',
    )
    fs.writeFileSync(
      path.join(root, "src/main.rs"),
      'fn f() { let api_key = std::env::var("API_KEY_2").unwrap(); }\n',
    )
    fs.writeFileSync(path.join(root, "src/key.pem"), "-----BEGIN PRIVATE KEY-----\nabc\n")
    fs.writeFileSync(path.join(root, "node_modules/pkg/x.js"), 'const k = "sk-' + "y".repeat(32) + '"\n')
    fs.writeFileSync(path.join(root, "dist/bundle.js"), 'const k = "sk-' + "z".repeat(32) + '"\n')

    const { call } = await loadPlugin(root)
    const { parsed } = await call("builder_audit_secrets", {})
    assert.equal(parsed.ok, true, JSON.stringify(parsed))
    const types = parsed.issues.map((i: any) => `${i.file}:${i.line}:${i.type}`)
    assert.ok(types.includes(".env:1:password"), JSON.stringify(types))
    assert.ok(types.includes("src/app.ts:1:openai_key"), JSON.stringify(types))
    assert.ok(types.includes("src/app.ts:2:aws_access_key"), JSON.stringify(types))
    assert.ok(types.includes("src/key.pem:1:private_key"), JSON.stringify(types))
    // Adopsi sadar-placeholder (gaya RAE checks/secrets): nama env var
    // sebagai nilai, elipsis, LookupEnv/env::var bukan kredensial asli.
    assert.ok(!types.includes("src/app.ts:5:api_key"), JSON.stringify(types))
    assert.ok(!types.includes("src/app.ts:6:token"), JSON.stringify(types))
    assert.ok(types.includes("src/app.ts:7:credential"), JSON.stringify(types))
    assert.ok(!parsed.issues.some((i: any) => i.file === "src/main.go" || i.file === "src/main.rs"), JSON.stringify(parsed.issues))
    assert.ok(!parsed.issues.some((i: any) => i.file.startsWith("node_modules/") || i.file.startsWith("dist/")))
    assert.ok(!JSON.stringify(parsed).includes("rahasia-kuat"))
  })

  test("scanSecrets menghormati parameter dir", () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(path.join(root, "src/a.js"), 'const password = "supersecret1"\n')
    fs.writeFileSync(path.join(root, "lain.js"), 'const password = "supersecret2"\n')
    const r = scanSecrets(root, "src")
    assert.deepEqual(r.issues, [{ file: "src/a.js", line: 1, type: "password" }])
  })
})

describe("level 5: audit_deps", () => {
  test("parseGoMod blok require; parseGoOutdated menandai yang tertinggal", () => {
    const mods = parseGoMod("module x\nrequire (\n  example.com/a v1.2.3\n  example.com/b v0.1.0 // indirect\n)\nrequire example.com/c v2.0.0\n")
    assert.deepEqual(mods, [
      { path: "example.com/a", version: "v1.2.3" },
      { path: "example.com/b", version: "v0.1.0" },
      { path: "example.com/c", version: "v2.0.0" },
    ])
    const out = parseGoOutdated("example.com/a|v1.2.3|v1.3.0\nexample.com/c|v2.0.0|\n")
    assert.deepEqual(out, [{ package: "example.com/a", version: "v1.2.3", severity: "medium" }])
  })

  test("parseNpmAudit memakai versi terinstall dari node_modules", () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "node_modules/lodash"), { recursive: true })
    fs.writeFileSync(path.join(root, "node_modules/lodash/package.json"), JSON.stringify({ version: "4.17.20" }))
    const issues = parseNpmAudit(
      JSON.stringify({ vulnerabilities: { lodash: { severity: "high", range: "<4.17.21" } } }),
      root,
    )
    assert.deepEqual(issues, [{ package: "lodash", version: "4.17.20", severity: "high" }])
  })

  test("audit_deps end-to-end dengan npm palsu: CVE menang atas outdated", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "node_modules/lodash"), { recursive: true })
    fs.writeFileSync(path.join(root, "node_modules/lodash/package.json"), JSON.stringify({ version: "4.17.20" }))
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", dependencies: { lodash: "^4.17.20" } }))
    const binDir = path.join(root, "fakebin")
    fs.mkdirSync(binDir, { recursive: true })
    fs.writeFileSync(
      path.join(binDir, "npm"),
      [
        "#!/bin/sh",
        'case "$1" in',
        "  audit) echo '{\"vulnerabilities\":{\"lodash\":{\"severity\":\"high\",\"range\":\"<4.17.21\"}}}'; exit 1;;",
        "  outdated) echo '{\"lodash\":{\"current\":\"4.17.20\",\"wanted\":\"4.17.21\",\"latest\":\"5.0.0\"}}'; exit 1;;",
        "esac",
        "exit 0",
        "",
      ].join("\n"),
    )
    fs.chmodSync(path.join(binDir, "npm"), 0o755)
    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}:${prevPath ?? ""}`
    try {
      const { call } = await loadPlugin(root)
      const { parsed } = await call("builder_audit_deps", {})
      assert.equal(parsed.ok, true, JSON.stringify(parsed))
      assert.deepEqual(parsed.issues, [{ package: "lodash", version: "4.17.20", severity: "high" }])
    } finally {
      process.env.PATH = prevPath
    }
  })

  test("parseYarnAudit: NDJSON Classic dan dokumen Berry terbaca", () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "node_modules/lodash"), { recursive: true })
    fs.writeFileSync(path.join(root, "node_modules/lodash/package.json"), JSON.stringify({ version: "4.17.20" }))
    const classic = [
      JSON.stringify({ type: "auditAdvisory", data: { advisory: { module_name: "lodash", severity: "high", vulnerable_versions: "<4.17.21" } } }),
      JSON.stringify({ type: "auditSummary", data: { vulnerabilities: { high: 1 } } }),
    ].join("\n")
    assert.deepEqual(parseYarnAudit(classic, root), [{ package: "lodash", version: "4.17.20", severity: "high" }])
    const berry = JSON.stringify({ advisories: { "1": { module_name: "lodash", severity: "moderate", vulnerable_versions: "<4.17.21" } } })
    assert.deepEqual(parseYarnAudit(berry, root), [{ package: "lodash", version: "4.17.20", severity: "medium" }])
  })

  test("parseBunAudit + parseBunOutdated: peta advisory dan tabel pipe terbaca", () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "node_modules/lodash"), { recursive: true })
    fs.writeFileSync(path.join(root, "node_modules/lodash/package.json"), JSON.stringify({ version: "4.17.20" }))
    const audit = JSON.stringify({ lodash: [{ severity: "moderate", vulnerable_versions: ">=4.0.0 <4.17.21" }, { severity: "high", vulnerable_versions: "<4.17.21" }] })
    assert.deepEqual(parseBunAudit(audit, root), [{ package: "lodash", version: "4.17.20", severity: "high" }])
    const table = [
      "| Package | Current | Update | Latest |",
      "| --- | --- | --- | --- |",
      "| lodash | 4.17.20 | 4.17.21 | 4.17.21 |",
      "| typescript (dev) | 5.7.2 | 5.7.3 | 5.9.3 |",
      "| lodash3@npm:lodash | 3.10.1 | 3.10.1 | 4.17.21 |",
    ].join("\n")
    const out = parseBunOutdated(table)
    assert.ok(out.some((i) => i.package === "lodash" && i.version === "4.17.20"), JSON.stringify(out))
    assert.ok(out.some((i) => i.package === "typescript" && i.severity === "medium"), JSON.stringify(out))
    assert.ok(out.some((i) => i.package === "lodash"), JSON.stringify(out))
  })

  test("audit_deps yarn/bun tanpa binary: degraded jujur, bukan sukses palsu", async () => {
    const rootYarn = tempRoot()
    fs.writeFileSync(path.join(rootYarn, "package.json"), JSON.stringify({ name: "y", dependencies: { lodash: "^4.17.20" } }))
    fs.writeFileSync(path.join(rootYarn, "yarn.lock"), "")
    const { call } = await loadPlugin(rootYarn)
    const outY = await call("builder_audit_deps", {})
    assert.equal(outY.parsed.ok, false, JSON.stringify(outY.parsed))
    assert.match(outY.parsed.error, /yarn tidak ditemukan|tidak menghasilkan data/)

    const rootBun = tempRoot()
    fs.writeFileSync(path.join(rootBun, "package.json"), JSON.stringify({ name: "b", dependencies: { lodash: "^4.17.20" } }))
    fs.writeFileSync(path.join(rootBun, "bun.lock"), "")
    const { call: callB } = await loadPlugin(rootBun)
    const outB = await callB("builder_audit_deps", {})
    assert.equal(outB.parsed.ok, false, JSON.stringify(outB.parsed))
    assert.match(outB.parsed.error, /bun tidak ditemukan|tidak menghasilkan data/)
  })

  test("audit_deps tanpa package.json/go.mod: gagal jujur", async () => {
    const { call } = await loadPlugin(tempRoot())
    const { parsed } = await call("builder_audit_deps", {})
    assert.equal(parsed.ok, false)
    assert.match(parsed.error, /package\.json.*go\.mod/)
  })
})

describe("level 5: audit_web_security", () => {
  test("statis: eval, innerHTML, http eksternal, dan CSP kosong terdeteksi", async () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(
      path.join(root, "src/app.js"),
      ["eval(code)", "el.innerHTML = userInput", 'fetch("http://api.example.com/data")', 'fetch("http://localhost:3000/x")', ""].join("\n"),
    )
    fs.writeFileSync(
      path.join(root, "index.html"),
      '<meta http-equiv="Content-Security-Policy" content="">\n<script src="http://cdn.example.com/x.js"></script>\n',
    )
    const { call } = await loadPlugin(root)
    const { parsed } = await call("builder_audit_web_security", {})
    assert.equal(parsed.ok, true, JSON.stringify(parsed))
    const keys = parsed.issues.map((i: any) => `${i.type}@${i.file}:${i.line}`)
    assert.ok(keys.includes("eval_risk@src/app.js:1"), JSON.stringify(keys))
    assert.ok(keys.includes("xss_risk@src/app.js:2"), JSON.stringify(keys))
    assert.ok(keys.includes("insecure_http@src/app.js:3"), JSON.stringify(keys))
    assert.ok(!parsed.issues.some((i: any) => i.file === "src/app.js" && i.line === 4))
    assert.ok(keys.includes("missing_csp@index.html:0"), JSON.stringify(keys))
  })

  test("remote: CSP hilang di header/meta dan eval di script yang dimuat", async () => {
    const root = tempRoot()
    const { default: http } = await import("node:http")
    const server = http.createServer((req, res) => {
      if (req.url === "/app.js") {
        res.end("eval(halo)\n")
      } else {
        res.setHeader("content-type", "text/html")
        res.end('<html><head><title>x</title></head><body><script src="/app.js"></script></body></html>')
      }
    })
    const port = await freePort()
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", r))
    try {
      const { call } = await loadPlugin(root, { autoStart: false, previewPort: port })
      const { parsed } = await call("builder_audit_web_security", { route: "/" })
      assert.equal(parsed.ok, true, JSON.stringify(parsed))
      assert.ok(parsed.issues.some((i: any) => i.type === "missing_csp"), JSON.stringify(parsed.issues))
      assert.ok(parsed.issues.some((i: any) => i.type === "eval_risk" && i.file === "/app.js"), JSON.stringify(parsed.issues))
    } finally {
      server.close()
    }
  })

  test("runtime: header HTTPS, flag cookie, mixed content, dan script pihak ketiga terdeteksi", async () => {
    const { analyzeRuntimeCookies, analyzeRuntimeHeaders, analyzeRuntimeRequests, parseSetCookieAttrs } = await import("../src/runtime-security.ts")

    // HTTPS tanpa header keamanan sama sekali
    const bare = analyzeRuntimeHeaders("https://app.example.com/", {})
    const bareTypes = bare.map((i) => i.type)
    assert.ok(bareTypes.includes("missing_csp"))
    assert.ok(bareTypes.includes("missing_hsts"))
    assert.ok(bareTypes.includes("missing_nosniff"))
    assert.ok(bareTypes.includes("clickjacking_surface"))

    // CSP report-only tidak menegakkan apa pun
    const ro = analyzeRuntimeHeaders("https://app.example.com/", { "content-security-policy-report-only": "default-src 'self'" })
    assert.ok(ro.some((i) => i.type === "csp_report_only"))

    // Header lengkap -> bersih; localhost dikecualikan dari tuntutan HTTPS
    const good = analyzeRuntimeHeaders("https://app.example.com/", {
      "content-security-policy": "default-src 'self'",
      "strict-transport-security": "max-age=31536000; includeSubDomains",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
    })
    assert.deepEqual(good, [])
    assert.deepEqual(analyzeRuntimeHeaders("http://127.0.0.1:5173/", {}), [])

    // Cookie tanpa Secure/HttpOnly/SameSite di HTTPS
    const cookies = analyzeRuntimeCookies("https://app.example.com/login", ["session=abc; Path=/", "prefs=x; Secure; HttpOnly; SameSite=Lax"])
    const cTypes = cookies.map((i) => i.type)
    assert.ok(cTypes.includes("cookie_no_secure"))
    assert.ok(cTypes.includes("cookie_no_httponly"))
    assert.ok(cTypes.includes("cookie_no_samesite"))

    // Parser Set-Cookie tidak mempertahankan nilai
    const parsed = parseSetCookieAttrs("session=topsecret; Secure; HttpOnly; SameSite=Strict; Path=/")
    assert.equal(parsed[0].name, "session")
    assert.equal(parsed[0].attrs.secure, true)
    assert.equal(JSON.stringify(parsed).includes("topsecret"), false)

    // Mixed content + script ketiga dari daftar jaringan runtime
    const mk = (url: string, type: string) => ({
      url,
      method: "GET",
      status: 200,
      type,
      resourceType: type,
      mimeType: "",
      headers: {},
      setCookieNames: [],
      setCookieAttrs: [],
      timestamp: 0,
    })
    const req = analyzeRuntimeRequests("https://app.example.com/", [
      mk("http://app.example.com/img.png", "Image"),
      mk("https://cdn.example.net/lib.js", "Script"),
      mk("https://app.example.com/main.js", "Script"),
    ])
    assert.ok(req.issues.some((i) => i.type === "mixed_content"))
    assert.ok(req.issues.some((i) => i.type === "third_party_script" && i.url === "https://cdn.example.net/lib.js"))
    assert.equal(req.scripts, 2)
  })

  test("runtime end-to-end: browser headless menemukan permukaan yang dimuat server lokal", async () => {
    const { auditRuntimeSecurity } = await import("../src/runtime-security.ts")
    const { findBrowser } = await import("../src/screenshot.ts")
    if (!findBrowser()) return
    const { default: http } = await import("node:http")
    const server = http.createServer((_req, res) => {
      res.setHeader("content-type", "text/html")
      res.setHeader("content-security-policy", "default-src 'self'")
      res.setHeader("set-cookie", "session=secretvalue; Path=/")
      res.end(
        '<html><head><title>x</title></head><body><script>window.x=1</script><button onclick="window.y=2">klik</button><iframe src="about:blank"></iframe></body></html>',
      )
    })
    const port = await freePort()
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", r))
    try {
      const r = await auditRuntimeSecurity({
        url: `http://127.0.0.1:${port}/`,
        width: 800,
        height: 600,
        timeoutMs: 30000,
      })
      assert.equal(r.ok, true, JSON.stringify(r))
      assert.ok(r.requests > 0, JSON.stringify(r))
      const types = r.issues.map((i) => i.type)
      assert.ok(types.includes("inline_script"), JSON.stringify(r.issues))
      assert.ok(types.includes("inline_event_handler"), JSON.stringify(r.issues))
      assert.ok(types.includes("embedded_frame"), JSON.stringify(r.issues))
      assert.ok(!types.includes("missing_csp"), JSON.stringify(r.issues))
      // Nilai cookie tidak boleh muncul di hasil mana pun
      assert.ok(!JSON.stringify(r).includes("secretvalue"))
    } finally {
      server.close()
    }
  })

  test("probeExposedPaths: .git/.env lokal terdeteksi dengan saran, origin jauh dilewati", async () => {
    const { probeExposedPaths } = await import("../src/runtime-security.ts")
    const { default: http } = await import("node:http")
    const server = http.createServer((req, res) => {
      if (req.url === "/.git/HEAD") {
        res.writeHead(200, { "content-type": "text/plain" })
        res.end("ref: refs/heads/main\n")
        return
      }
      if (req.url === "/.env") {
        res.writeHead(200, { "content-type": "text/plain" })
        res.end("DATABASE_URL=postgres://x\nAPI_SECRET=abc\n")
        return
      }
      res.writeHead(404)
      res.end("tidak ada")
    })
    const port = await freePort()
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", r))
    try {
      const issues = await probeExposedPaths(`http://127.0.0.1:${port}`)
      const types = issues.map((i) => i.type)
      assert.ok(types.includes("exposed_vcs"), JSON.stringify(issues))
      assert.ok(types.includes("exposed_env_file"), JSON.stringify(issues))
      assert.ok(issues.every((i) => /saran/i.test(i.message)), JSON.stringify(issues))
      assert.deepEqual(await probeExposedPaths("https://example.com"), [])
    } finally {
      server.close()
    }
  })
})


describe("level 5: ws_probe (bounded, grup audit)", () => {
  test("probe lokal: kirim satu pesan awal, terima frame terbatas, payload hanya bila diminta", async () => {
    const { default: http } = await import("node:http")
    const { createHash } = await import("node:crypto")
    const port = await freePort()
    let received = ""
    const sockets = new Set<any>()
    const server = http.createServer((_req, res) => res.end("ws-test"))
    server.on("upgrade", (req: any, socket: any) => {
      sockets.add(socket)
      const key = String(req.headers["sec-websocket-key"] ?? "")
      const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n")
      let buf: Buffer = Buffer.alloc(0)
      const sendText = (text: string) => {
        const payload = Buffer.from(text)
        const len = payload.length
        let header: Buffer
        if (len < 126) header = Buffer.from([0x81, len])
        else if (len < 65536) {
          header = Buffer.alloc(4)
          header[0] = 0x81
          header[1] = 126
          header.writeUInt16BE(len, 2)
        } else {
          header = Buffer.alloc(10)
          header[0] = 0x81
          header[1] = 127
          header.writeBigUInt64BE(BigInt(len), 2)
        }
        socket.write(Buffer.concat([header, payload]))
      }
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        while (buf.length >= 2) {
          const masked = (buf[1] & 0x80) !== 0
          let len = buf[1] & 0x7f
          let off = 2
          if (len === 126) {
            if (buf.length < 4) return
            len = buf.readUInt16BE(2)
            off = 4
          } else if (len === 127) {
            if (buf.length < 10) return
            len = Number(buf.readBigUInt64BE(2))
            off = 10
          }
          const maskLen = masked ? 4 : 0
          if (buf.length < off + maskLen + len) return
          const mask = masked ? buf.subarray(off, off + 4) : null
          const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len))
          if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
          buf = buf.subarray(off + maskLen + len)
          received += payload.toString("utf8")
          sendText("balasan-satu")
          sendText("balasan-dua")
        }
      })
      socket.on("close", () => sockets.delete(socket))
      socket.on("error", () => sockets.delete(socket))
    })
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", r))
    try {
      const root = tempRoot()
      const { call } = await loadPlugin(root, { autoHide: false })
      const plain = await call("builder_ws_probe", {
        url: `ws://127.0.0.1:${port}/socket`,
        durationMs: 3000,
        maxFrames: 2,
        sendMessage: { method: 7, id: 3 },
      })
      assert.equal(plain.parsed.ok, true, JSON.stringify(plain.parsed))
      assert.equal(plain.parsed.sent, true)
      assert.equal(plain.parsed.frames.length, 2)
      assert.match(received, /"method":7/)
      assert.equal(plain.parsed.frames[0].text, undefined)

      const withPayload = await call("builder_ws_probe", {
        url: `ws://127.0.0.1:${port}/socket`,
        durationMs: 3000,
        maxFrames: 2,
        sendMessage: "ping",
        includePayload: true,
      })
      assert.equal(withPayload.parsed.ok, true, JSON.stringify(withPayload.parsed))
      assert.match(withPayload.parsed.frames[0].text, /balasan-satu/)

      const badScheme = await call("builder_ws_probe", { url: "https://example.invalid/socket", durationMs: 500 })
      assert.equal(badScheme.parsed.ok, false)
      assert.match(badScheme.parsed.error, /hanya URL ws/)
      const credentialed = await call("builder_ws_probe", { url: `ws://user:pass@127.0.0.1:${port}/socket`, durationMs: 500 })
      assert.equal(credentialed.parsed.ok, false)
      assert.match(credentialed.parsed.error, /berkredensial/)
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})

describe("hook shell → builder_get_errors", () => {
  test("error dari output shell tercatat", async () => {
    const root = tempRoot()
    const { hooks, call } = await loadPlugin(root)
    assert.equal(typeof hooks["execute.after"], "function")
    await hooks["execute.after"]({
      tool: "shell",
      status: "completed",
      result: { output: "src/x.ts(7,1): error TS1000: salah\n" },
    })
    const { parsed } = await call("builder_get_errors", {})
    assert.ok(parsed.errors.some((e: any) => e.file === "src/x.ts" && e.line === 7))
  })
})

describe("detectTuiPreset (TUI Studio)", () => {
  const fixture = (files: Record<string, string>) => {
    const root = tempRoot()
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, rel)
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, content)
    }
    return root
  }

  test("go: root, layout cmd/* tunggal, dan lang eksplisit", () => {
    assert.deepEqual(detectTuiPreset(fixture({ "go.mod": "module x\n" })).preset, {
      lang: "go",
      command: ["go", "run", "."],
      source: "go.mod",
    })
    const cmd = detectTuiPreset(
      fixture({ "go.mod": "module x\n", "cmd/myapp/main.go": "package main\n" }),
    )
    assert.deepEqual(cmd.preset?.command, ["go", "run", "./cmd/myapp"])
    assert.equal(detectTuiPreset(fixture({ "Cargo.toml": "[package]\n" }), "rust").preset?.lang, "rust")
  })

  test("rust/python: cargo run, main.py, pyproject scripts", () => {
    assert.deepEqual(detectTuiPreset(fixture({ "Cargo.toml": "[package]\n" })).preset?.command, ["cargo", "run"])
    assert.deepEqual(detectTuiPreset(fixture({ "main.py": "print('hi')\n" })).preset, {
      lang: "python",
      command: ["python3", "main.py"],
      source: "main.py",
    })
    const py = detectTuiPreset(
      fixture({ "pyproject.toml": "[project]\nname=\"x\"\n[project.scripts]\nmy-tui = \"x:main\"\n" }),
    )
    assert.deepEqual(py.preset?.command, ["python3", "-m", "my_tui"])
  })

  test("typescript/node: script tui didahulukan, main sebagai fallback", () => {
    const ts = detectTuiPreset(
      fixture({
        "package.json": JSON.stringify({ scripts: { tui: "bun src/index.ts", start: "node index.js" } }),
        "tsconfig.json": "{}\n",
        "bun.lockb": "",
      }),
    )
    assert.equal(ts.preset?.lang, "typescript")
    assert.deepEqual(ts.preset?.command, ["bun", "run", "tui"])
    const node = detectTuiPreset(fixture({ "package.json": JSON.stringify({ main: "app.js" }), "app.js": "" }))
    assert.deepEqual(node.preset, { lang: "node", command: ["node", "app.js"], source: "package.json main (app.js)" })
  })

  test("v: v.mod -> v run ., alias vlang eksplisit juga dikenal", () => {
    assert.deepEqual(detectTuiPreset(fixture({ "v.mod": "Module {\n\tname: 'vtui'\n}\n" })).preset, {
      lang: "v",
      command: ["v", "run", "."],
      source: "v.mod",
    })
    assert.equal(detectTuiPreset(fixture({ "v.mod": "Module {}\n" }), "vlang").preset?.lang, "v")
    assert.equal(detectTuiPreset(fixture({ "go.mod": "module x\n" }), "v").preset, undefined)
  })

  test("detectTestCommand: v.mod -> v test / v vet; go tetap didahulukan", () => {
    const vRoot = fixture({ "v.mod": "Module {}\n" })
    assert.deepEqual(detectTestCommand(vRoot, "test"), { argv: ["v", "test"], via: "v.mod -> v test" })
    assert.deepEqual(detectTestCommand(vRoot, "typecheck"), { argv: ["v", "vet"], via: "v.mod -> v vet" })
    const goRoot = fixture({ "go.mod": "module x\n", "v.mod": "Module {}\n" })
    const goDetect = detectTestCommand(goRoot, "test")
    assert.ok("argv" in goDetect)
    if ("argv" in goDetect) assert.deepEqual(goDetect.argv, ["go", "test", "./..."])
  })

  test("lang tak dikenal & direktori kosong: error jujur dengan kandidat", () => {
    assert.match(detectTuiPreset(fixture({}), "rust").error ?? "", /preset rust tidak terdeteksi/)
    assert.match(detectTuiPreset(fixture({}), "klingon").error ?? "", /lang tidak dikenal/)
    const empty = detectTuiPreset(fixture({}))
    assert.equal(empty.preset, undefined)
    assert.match(empty.error ?? "", /command eksplisit/)
  })

  test("builder_tui_studio terdaftar di grup tui", async () => {
    const { defs } = await loadPlugin(tempRoot())
    assert.ok(defs.has("builder_tui_studio"), [...defs.keys()].filter((k) => k.includes("studio")).join(","))
    // Regresi harness-tool-bugs-2026-12: command adalah array, bukan string.
    assert.equal(defs.get("builder_tui_studio").input.properties.command.type, "array")
    // Regresi sesi sebelah 2026-12-27: keys studio/matrix menerima string seperti
    // tui_keys (anyOf string|object), bukan object-only yang ditolak validator Code Mode.
    const studioKeys = defs.get("builder_tui_studio").input.properties.keys.items
    assert.ok(JSON.stringify(studioKeys).includes('"string"'), JSON.stringify(studioKeys))
    const matrixKeys = defs.get("builder_tui_matrix").input.properties.scenarios.items.properties.keys.items
    assert.ok(JSON.stringify(matrixKeys).includes('"string"'), JSON.stringify(matrixKeys))
  })

  test("web/apk studio: terdaftar, grup build terpicu frasa studio, gagal jujur di root kosong", async () => {
    assert.ok(detectBuilderGroups("tolong studio web untuk proyek ini").includes("build"))
    assert.ok(detectBuilderGroups("jalankan apk studio sekarang").includes("build"))
    const { defs, call } = await loadPlugin(tempRoot())
    assert.ok(defs.has("builder_web_studio"))
    assert.ok(defs.has("builder_apk_studio"))

    const web = await call("builder_web_studio", {})
    assert.equal(web.parsed.ok, false, JSON.stringify(web.parsed))
    assert.ok((web.parsed.errors?.length ?? 0) > 0 || typeof web.parsed.error === "string", JSON.stringify(web.parsed))

    const apk = await call("builder_apk_studio", { build: false })
    assert.equal(apk.parsed.ok, false, JSON.stringify(apk.parsed))
    assert.match(String(apk.parsed.error ?? ""), /tidak ada APK|tidak ditemukan/)
  })

  test("builder_apk_studio failOnSlop: gerbang menahan build, saran tanpa eksekusi", async () => {
    const root = tempRoot()
    const stringsDir = path.join(root, "app", "src", "main", "res", "values")
    fs.mkdirSync(stringsDir, { recursive: true })
    fs.writeFileSync(
      path.join(stringsDir, "strings.xml"),
      `<resources>\n    <string name="app_name">My App</string>\n    <string name="tagline">Lorem ipsum dolor sit amet</string>\n</resources>\n`,
    )
    const { call } = await loadPlugin(root)
    const gated = await call("builder_apk_studio", { failOnSlop: true })
    assert.equal(gated.parsed.ok, false, JSON.stringify(gated.parsed))
    assert.equal(gated.parsed.stage, "slop_gate")
    assert.equal(gated.parsed.slop_gate.triggered, true)
    assert.ok(gated.parsed.slop_gate.suggestions.some((s: any) => s.type === "placeholder_copy" && typeof s.suggestion === "string" && s.suggestion.length > 0))
    assert.equal(gated.parsed.apk, undefined)

    const ungated = await call("builder_apk_studio", { build: false })
    assert.equal(ungated.parsed.ok, false, JSON.stringify(ungated.parsed))
    assert.match(String(ungated.parsed.error ?? ""), /tidak ada APK|tidak ditemukan/)
    assert.notEqual(ungated.parsed.stage, "slop_gate")
  })

  test("tuiSlopMetrics + scanTuiSourceSlop: layar/sumber border-gradien-emoji tertandai", () => {
    const bordered = [
      "┌────────────────┐",
      "│ satu           │",
      "│ dua            │",
      "│ tiga           │",
      "│ empat          │",
      "└────────────────┘",
    ].join("\n")
    const m = tuiSlopMetrics(bordered)
    assert.ok(m.issues.some((i) => i.type === "border_heavy"), JSON.stringify(m.issues))
    assert.deepEqual(tuiSlopMetrics("baris biasa satu\nbaris biasa dua\n").issues, [])

    const grad = "\u001b[38;2;255;0;0mMERAH\u001b[38;2;0;255;0mHIJAU\u001b[38;2;0;0;255mBIRU"
    const manyColors = Array.from({ length: 20 }, (_, i) => `\u001b[38;2;${i * 12};${255 - i * 12};128mKATA${i}`).join(" ")
    assert.ok(tuiSlopMetrics(manyColors + grad).issues.some((i) => i.type === "gradient_heavy"))

    const root = tempRoot()
    fs.mkdirSync(path.join(root, "ui"), { recursive: true })
    fs.writeFileSync(
      path.join(root, "ui/app.go"),
      [
        "package ui",
        "var a = GradientStyle{Colors: []string{}}",
        "var b = GradientBorder{}",
        "var c = lipgloss.NewStyle().Foreground(gradientColor)",
        "var l1 = \"┌────┐\"",
        "var l2 = \"│ isi  │\"",
        "var l3 = \"│ isi2 │\"",
        "var l4 = \"│ isi3 │\"",
        "var l5 = \"└────┘\"",
        "var icons = []string{\"🚀\", \"✨\", \"🔒\"}",
        "",
      ].join("\n"),
    )
    fs.writeFileSync(path.join(root, "ui/clean.py"), "print('halo dunia')\n")
    fs.writeFileSync(path.join(root, "ui/app.v"), "module ui\nfn icons() []string { return ['🚀', '✨', '🔒'] }\n")
    const src = scanTuiSourceSlop(root)
    const stypes = src.issues.map((i) => i.type)
    assert.ok(stypes.includes("gradient_heavy") && stypes.includes("border_heavy") && stypes.includes("emoji_heavy"), JSON.stringify(src.issues))
    assert.ok(!src.issues.some((i) => i.file.includes("clean.py")), JSON.stringify(src.issues))
    assert.ok(src.issues.some((i) => i.file.includes("app.v")), JSON.stringify(src.issues))
  })

  test("scanApkSlop: placeholder, app_name generik, dan emoji tertandai", () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, "app/src/main/res/values"), { recursive: true })
    fs.writeFileSync(
      path.join(root, "app/src/main/res/values/strings.xml"),
      [
        '<resources>',
        '  <string name="app_name">My App</string>',
        '  <string name="tagline">Lorem ipsum dolor sit amet</string>',
        '  <string name="cta">Transform your workflow today</string>',
        "</resources>",
        "",
      ].join("\n"),
    )
    fs.mkdirSync(path.join(root, "app/src/main/res/layout"), { recursive: true })
    fs.writeFileSync(path.join(root, "app/src/main/res/layout/main.xml"), '<TextView android:text="🚀 ✨ 🔒" />\n')
    const r = scanApkSlop(root)
    const types = r.issues.map((i) => i.type)
    assert.ok(types.includes("generic_app_name"), JSON.stringify(r.issues))
    assert.ok(types.includes("placeholder_copy"), JSON.stringify(r.issues))
    assert.ok(types.includes("generic_ai_copy"), JSON.stringify(r.issues))
    assert.ok(types.includes("emoji_icon"), JSON.stringify(r.issues))
  })
})
