import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"
import { resolveProjectDir, toPosixPath } from "./paths.ts"

// Daftar file proyek untuk builder_list_files: path relatif terhadap root.
// Pada repo git, enumerasi memakai `git ls-files --exclude-standard`
// (menghormati .gitignore/.ignore/global, seperti ripgrep); di luar repo
// git, fallback walk dengan daftar direktori berat yang dilewati supaya
// balasannya kecil dan relevan untuk AI.

export const EXCLUDED_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".nuxt", "coverage"])
const MAX_DEPTH = 6
const MAX_ENTRIES = 500

export type ListFilesResult =
  | { ok: true; files: string[]; truncated: boolean }
  | { ok: false; error: string }

export interface ListFilesOptions {
  /** Hanya sertakan file dengan ekstensi ini (mis. ".go" atau "go"). Direktori tetap disertakan. */
  ext?: string
}

function normalizeExt(ext?: string): string | undefined {
  const t = ext?.trim().toLowerCase()
  if (!t) return undefined
  return t.startsWith(".") ? t : `.${t}`
}

function isInside(rootAbs: string, abs: string): boolean {
  const rel = path.relative(rootAbs, abs)
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel))
}

/** Enumerasi via git ls-files; undefined bila bukan repo git / git gagal. */
function listViaGit(
  rootAbs: string,
  targetAbs: string,
  ext?: string,
): { files: string[]; truncated: boolean } | undefined {
  let top: string
  try {
    top = path.resolve(
      execFileSync("git", ["-C", targetAbs, "rev-parse", "--show-toplevel"], {
        encoding: "utf8",
        timeout: 10000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim(),
    )
  } catch {
    return undefined
  }
  let out: string
  try {
    out = execFileSync("git", ["-C", top, "ls-files", "--cached", "--others", "--exclude-standard", "--", "."], {
      encoding: "utf8",
      timeout: 30000,
      maxBuffer: 8_000_000,
      stdio: ["ignore", "pipe", "ignore"],
    })
  } catch {
    return undefined
  }
  const targetRelToTop = toPosixPath(path.relative(top, targetAbs))
  const entries = new Set<string>()
  let truncated = false
  for (const rawLine of out.split("\n")) {
    const relTop = rawLine.trim()
    if (!relTop) continue
    if (targetRelToTop && targetRelToTop !== ".") {
      if (!(relTop === targetRelToTop || relTop.startsWith(targetRelToTop + "/"))) continue
    }
    const relTarget = targetRelToTop && targetRelToTop !== "." ? relTop.slice(targetRelToTop.length + 1) : relTop
    if (!relTarget || relTarget.split("/").length - 1 > MAX_DEPTH) continue
    if (ext && !relTop.toLowerCase().endsWith(ext)) continue
    const abs = path.join(top, relTop)
    if (!isInside(rootAbs, abs)) continue
    const relRoot = toPosixPath(path.relative(rootAbs, abs))
    entries.add(relRoot)
    // Sintesis entri direktori leluhur agar tampilan tetap seperti walk.
    const segs = relRoot.split("/")
    for (let i = 1; i < segs.length; i++) entries.add(`${segs.slice(0, i).join("/")}/`)
  }
  const sorted = [...entries].sort()
  if (sorted.length > MAX_ENTRIES) truncated = true
  return { files: sorted.slice(0, MAX_ENTRIES), truncated }
}

/** Telusuri direktori di dalam proyek (default: root).
 * Symlink di dalam penelusuran tidak diikuti; target eksplisit yang
 * merupakan symlink ke direktori di dalam proyek boleh didaftar. */
export function listProjectFiles(root: string, dirInput?: string, opts: ListFilesOptions = {}): ListFilesResult {
  const rootAbs = path.resolve(root)
  const resolved = resolveProjectDir(root, dirInput)
  if (!resolved.ok) return { ok: false, error: resolved.error }
  const targetAbs = resolved.abs
  const ext = normalizeExt(opts.ext)

  let stat: fs.Stats
  try {
    stat = fs.statSync(targetAbs)
  } catch {
    return { ok: false, error: `dir tidak ditemukan: ${dirInput || "."}` }
  }
  if (!stat.isDirectory()) return { ok: false, error: `bukan direktori: ${dirInput}` }

  const viaGit = listViaGit(rootAbs, targetAbs, ext)
  if (viaGit) return { ok: true, files: viaGit.files, truncated: viaGit.truncated }

  const files: string[] = []
  let truncated = false

  const walk = (absDir: string, depth: number): void => {
    if (truncated) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (truncated) return
      // Direktori dotfile (.cache, .bun, .git, ...) adalah noise struktur proyek;
      // file dotfile (.gitignore, .env.example) tetap ditampilkan. .github
      // adalah pengecualian: workflow CI adalah struktur proyek yang nyata.
      if (entry.isDirectory() && (EXCLUDED_DIRS.has(entry.name) || (entry.name.startsWith(".") && entry.name !== ".github"))) continue

      const abs = path.join(absDir, entry.name)
      const rel = toPosixPath(path.relative(rootAbs, abs))
      const isDir = entry.isDirectory()
      // Dirent melaporkan symlink-sebagai-direktori sebagai symlink (bukan
      // direktori): catat dengan "/" bila targetnya direktori, jangan ditelusuri.
      let linkToDir = false
      if (entry.isSymbolicLink()) {
        try {
          linkToDir = fs.statSync(abs).isDirectory()
        } catch {}
      }
      const dirEntry = isDir || linkToDir
      if (!dirEntry && ext && !rel.toLowerCase().endsWith(ext)) continue

      if (files.length >= MAX_ENTRIES) {
        truncated = true
        return
      }
      files.push(dirEntry ? `${rel}/` : rel)

      if (isDir) {
        if (depth < MAX_DEPTH) walk(abs, depth + 1)
        else truncated = true // direktori ini dicatat tapi isinya tidak ditelusuri
      }
    }
  }

  walk(targetAbs, 0)
  files.sort()
  return { ok: true, files, truncated }
}
