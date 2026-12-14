import { describe, test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import plugin from "../src/index.ts"
import { parseErrors, ErrorStore } from "../src/errors.ts"
import { resolveInsideProject } from "../src/paths.ts"
import { checkSyntax } from "../src/syntax.ts"
import { findBrowser } from "../src/screenshot.ts"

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
  test("empat tool terdaftar dengan nama builder_*", async () => {
    const { defs } = await loadPlugin(tempRoot())
    assert.deepEqual(
      [...defs.keys()].sort(),
      ["builder_get_errors", "builder_preview", "builder_screenshot", "builder_write_file"],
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
