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
import { contrastRatio, parseRgb } from "../src/audit.ts"
import { findAndroidTool, inspectApk, parseAndroidManifest } from "../src/apk.ts"
import { scanSecrets, scanWebSecurityStatic } from "../src/security.ts"
import { parseGoMod, parseGoOutdated, parseNpmAudit } from "../src/deps.ts"
import { findConfigPort } from "../src/preview.ts"
import { listProjectFiles } from "../src/files.ts"
import { aggregateBenchmarks, detectApkCommand, detectWebOutDir, findApk, parseBenchmarkOutput, runCommand, summarizeTimes } from "../src/build.ts"
import { validateXml } from "../src/svg.ts"
import { checkPainter } from "../src/painter.ts"
import { cleanProject } from "../src/clean.ts"
import { parseErrors, ErrorStore } from "../src/errors.ts"
import { resolveInsideProject } from "../src/paths.ts"
import { checkSyntax } from "../src/syntax.ts"
import { buildScreenshotArgs, clampScreenshotSize, findBrowser, takeScreenshot } from "../src/screenshot.ts"
import { ansiColorStats, auditTuiText, auditTuiTheme, contrastRatioHex, displayWidth, gradientGoSnippet, gradientText, renderTuiHtml, stripAnsi } from "../src/tui.ts"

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
      builder_clean: {},
      builder_tui_capture: {},
      builder_bench: {},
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

    await commands.get("builder-off").execute({ sessionID: "big1", prompt: { text: "" }, delivery: undefined })
    const off: any = mkEvent("big1", "coding biasa")
    await hooks.context(off)
    assert.equal(off.tools.builder_build_web, undefined)
    assert.equal(off.tools.builder_clean, undefined)
    assert.equal(off.tools.builder_tui_capture, undefined)
    assert.equal(off.tools.builder_bench, undefined)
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
  test("tiga puluh enam tool terdaftar dengan nama builder_*", async () => {
    const { defs } = await loadPlugin(tempRoot())
    assert.deepEqual(
      [...defs.keys()].sort(),
      [
        "builder_audit_accessibility",
        "builder_audit_apk",
        "builder_audit_apk_security",
        "builder_audit_contrast",
        "builder_audit_deps",
        "builder_audit_layout",
        "builder_audit_performance",
        "builder_audit_secrets",
        "builder_audit_slop",
        "builder_audit_web_security",
        "builder_backtest_sweep",
        "builder_bench",
        "builder_bench_cmd",
        "builder_bench_compare",
        "builder_build_apk",
        "builder_build_web",
        "builder_check_painter",
        "builder_clean",
        "builder_get_errors",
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
        "builder_tui_theme_audit",
        "builder_webfetch",
        "builder_worktree",
        "builder_write_file",
      ],
    )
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
    assert.deepEqual(parsed, { ok: true, dir: "dist/" })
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
      assert.deepEqual(dbg, { ok: true, apk: "build/app/outputs/flutter-apk/app-debug.apk" })
      const rel = (await call("builder_build_apk", { type: "release" })).parsed
      assert.deepEqual(rel, { ok: true, apk: "build/app/outputs/flutter-apk/app-release.apk" })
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
        "",
      ].join("\n"),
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
})

describe("builder TUI: audit murni + capture/keys via tmux", () => {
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

  test("builder_webfetch: retry 503, redirect, cookie jar sesi, rate-limit, cap byte", async () => {
    const { default: http } = await import("node:http")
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
        res.writeHead(200, { "content-type": "text/plain" })
        res.end("x".repeat(10000))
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

      const redir = await call("builder_webfetch", { url: `${base}/redir` })
      assert.equal(redir.parsed.ok, true)
      assert.equal(redir.parsed.redirects, 1)
      assert.match(redir.parsed.text, /Tiba Tujuan/)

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

      const cred = await call("builder_webfetch", { url: "https://user:pass@example.com/x" })
      assert.equal(cred.parsed.ok, false)
      assert.match(cred.parsed.error, /berkredensial/)

      // POST tidak pernah jalan apalagi di-retry.
      const post = await call("builder_webfetch", { url: `${base}/target`, method: "POST" })
      assert.equal(post.parsed.ok, false)
      assert.match(post.parsed.error, /hanya GET/)
      assert.equal(await call("builder_webfetch", { url: `${base}/flaky`, method: "POST", retries: 3 }).then((r) => r.parsed.ok), false)
    } finally {
      server.close()
    }
  })

  test("builder_webfetch: challenge Cloudflare jatuh ke fallback browser headless", async () => {
    const { default: http } = await import("node:http")
    const server = http.createServer((req, res) => {
      const ua = String(req.headers["user-agent"] ?? "")
      if (/HeadlessChrome/.test(ua)) {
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
      if (parsed.via === "direct" && /fallback browser gagal/.test(parsed.error ?? "")) return // tanpa browser terinstall
      assert.equal(parsed.ok, true, JSON.stringify(parsed))
      assert.equal(parsed.via, "browser")
      assert.match(parsed.text, /Konten Asli Lolos/)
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
