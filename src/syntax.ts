import * as path from "node:path"
import { createRequire } from "node:module"
import * as vm from "node:vm"
import type { BuilderError } from "./errors.ts"

export interface SyntaxResult {
  errors: BuilderError[]
  /** false = tidak bisa diperiksa di lingkungan ini (file tetap ditulis, tanpa klaim valid) */
  checked: boolean
  via: string
}

const JS_EXTS = new Set([".js", ".mjs", ".cjs"])
const TS_EXTS = new Set([".ts", ".mts", ".cts", ".tsx", ".jsx"])

export function isCheckableFile(relPath: string): boolean {
  const ext = path.extname(relPath).toLowerCase()
  return JS_EXTS.has(ext) || TS_EXTS.has(ext)
}

type TsModule = any
// Cache per root proyek: proyek berbeda bisa punya versi TS berbeda.
const tsCacheByRoot = new Map<string, TsModule>()

function loadTypeScript(projectRoot: string): TsModule | undefined {
  const cached = tsCacheByRoot.get(projectRoot)
  if (cached) return cached
  const tryRequire = (from: string) => {
    try {
      return createRequire(from)("typescript")
    } catch {
      return undefined
    }
  }
  // 1) typescript milik proyek (proyek vite umumnya punya)
  const fromProject = tryRequire(path.join(projectRoot, "package.json"))
  // 2) typescript di sebelah plugin ini (node_modules builder, bila diinstall)
  const fromPlugin = fromProject ?? tryRequire(import.meta.url)
  const ts = fromProject ?? fromPlugin
  if (ts) tsCacheByRoot.set(projectRoot, ts)
  return ts
}

function lineFromBunError(err: unknown): number {
  const msg = err instanceof Error ? err.message : String(err)
  const m = msg.match(/:(\d+):(\d+)/) ?? msg.match(/line[:\s]*(\d+)/i)
  return m ? Math.max(1, Number(m[1])) : 0
}

function checkWithBun(content: string, relPath: string): SyntaxResult | undefined {
  const bun = (globalThis as any).Bun
  if (!bun || typeof bun.Transpiler !== "function") return undefined
  const ext = path.extname(relPath).toLowerCase()
  const loader =
    ext === ".tsx" ? "tsx" : ext === ".ts" || ext === ".mts" || ext === ".cts" ? "ts" : ext === ".jsx" ? "jsx" : "js"
  try {
    new bun.Transpiler({ loader }).transformSync(content)
    return { errors: [], checked: true, via: "bun" }
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).split("\n").filter(Boolean)[0] ?? "syntax error"
    return { errors: [{ file: relPath, line: lineFromBunError(err), message }], checked: true, via: "bun" }
  }
}

function checkWithTypeScript(content: string, relPath: string, ts: TsModule): SyntaxResult {
  const ext = path.extname(relPath).toLowerCase()
  const result = ts.transpileModule(content, {
    reportDiagnostics: true,
    fileName: relPath,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      // jsx hanya untuk file yang membutuhkannya — mengirim undefined membuat
      // transpileModule melaporkan error config palsu pada file JS biasa
      ...(ext === ".tsx" || ext === ".jsx" ? { jsx: ts.JsxEmit.Preserve } : {}),
      allowJs: true,
    },
  })
  const errors: BuilderError[] = []
  const seen = new Set<string>()
  for (const d of result.diagnostics ?? []) {
    if (d.category !== ts.DiagnosticCategory.Error) continue
    let line = 0
    if (d.file && typeof d.start === "number") {
      line = ts.getLineAndCharacterOfPosition(d.file, d.start).line + 1
    }
    const entry = {
      file: relPath,
      line,
      message: ts.flattenDiagnosticMessageText(d.messageText, " ").replace(/\s+/g, " ").trim(),
    }
    const key = `${entry.file}:${entry.line}:${entry.message}`
    if (!seen.has(key)) {
      seen.add(key)
      errors.push(entry)
    }
  }
  return { errors, checked: true, via: "typescript" }
}

/** Fitur module yang tidak bisa diparse Script goal — laporkan "tidak diperiksa", bukan error. */
const MODULE_FEATURE =
  /(Cannot use 'import\.meta'|import\.meta|await is only valid|top-level await|Cannot use import statement outside a module|Unexpected token 'export'|Illegal return statement)/i

function checkWithVm(content: string, relPath: string): SyntaxResult {
  try {
    new vm.Script(content, { filename: relPath })
    return { errors: [], checked: true, via: "vm" }
  } catch (err) {
    const message = err instanceof Error ? err.message.split("\n")[0] : String(err)
    if (MODULE_FEATURE.test(message)) {
      return { errors: [], checked: false, via: "skipped-esm" }
    }
    let line = 0
    const stack = err instanceof Error ? err.stack ?? "" : ""
    const m = stack.match(new RegExp(`${relPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(\\d+)`)) ??
      stack.match(/<anonymous>:(\d+)/)
    if (m) line = Math.max(1, Number(m[1]))
    return { errors: [{ file: relPath, line, message }], checked: true, via: "vm" }
  }
}

/**
 * Cek syntax tanpa false-positive: lapisan yang tidak tersedia membuat
 * hasil "tidak diperiksa" (checked=false), bukan mengarang error.
 * Urutan: Bun.Transpiler (runtime OpenCode) → TypeScript proyek → vm.Script (JS non-ESM saja).
 */
export function checkSyntax(content: string, relPath: string, projectRoot: string): SyntaxResult {
  if (!isCheckableFile(relPath)) return { errors: [], checked: false, via: "skipped-non-js" }

  const bun = checkWithBun(content, relPath)
  if (bun) return bun

  const ts = loadTypeScript(projectRoot)
  if (ts) return checkWithTypeScript(content, relPath, ts)

  const ext = path.extname(relPath).toLowerCase()
  if (JS_EXTS.has(ext)) {
    // Script goal menolak fitur module — jangan laporkan itu sebagai error syntax.
    // .mjs selalu module;sisanya dideteksi dari pola import/export/import.meta/
    // top-level await/return-atas (CJS) di awal baris.
    if (
      ext === ".mjs" ||
      /(^|\n)\s*(import\b|export\b|await\s|return\b)/.test(content) ||
      /\bimport\.meta\b/.test(content)
    ) {
      return { errors: [], checked: false, via: "skipped-esm" }
    }
    return checkWithVm(content, relPath)
  }
  return { errors: [], checked: false, via: "skipped-no-parser" }
}
