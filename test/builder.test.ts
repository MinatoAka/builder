import { describe, test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import plugin, { normalizeRoute, normalizeTheme, resolveTargetUrl } from "../src/index.ts"
import { listProjectFiles } from "../src/files.ts"
import { detectApkCommand, detectWebOutDir, findApk } from "../src/build.ts"
import { validateXml } from "../src/svg.ts"
import { checkPainter } from "../src/painter.ts"
import { cleanProject } from "../src/clean.ts"
import { parseErrors, ErrorStore } from "../src/errors.ts"
import { resolveInsideProject } from "../src/paths.ts"
import { checkSyntax } from "../src/syntax.ts"
import { buildScreenshotArgs, findBrowser } from "../src/screenshot.ts"

const BUILDER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "builder-test-"))
}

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
  let namespace: any
  const hooks: Record<string, any> = {}
  const ctx: any = {
    options,
    location: { directory: root, project: { canonical: root } },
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
  return { defs, hooks, call, cleanup: typeof cleanup === "function" ? cleanup : () => {} }
}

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
  test("sebelas tool terdaftar dengan nama builder_*", async () => {
    const { defs } = await loadPlugin(tempRoot())
    assert.deepEqual(
      [...defs.keys()].sort(),
      [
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
    assert.equal(normalizeRoute("").ok, false)
    assert.equal(normalizeRoute(42).ok, false)
  })

  test("normalizeTheme: hanya light/dark, case-insensitive", () => {
    assert.deepEqual(normalizeTheme("Dark"), { ok: true, theme: "dark" })
    assert.deepEqual(normalizeTheme(" light "), { ok: true, theme: "light" })
    assert.equal(normalizeTheme("sepia").ok, false)
    assert.equal(normalizeTheme("").ok, false)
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
    assert.deepEqual((await call("builder_check_painter", { path: "assets/icon.svg" })).parsed, { ok: true, valid: true })
    assert.deepEqual((await call("builder_check_painter", { path: "src/painter.js" })).parsed, { ok: true, valid: true })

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
