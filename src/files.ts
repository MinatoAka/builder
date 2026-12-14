import * as fs from "node:fs"
import * as path from "node:path"
import { resolveProjectDir, toPosixPath } from "./paths.ts"

// Daftar file proyek untuk builder_list_files: path relatif terhadap root,
// direktori berat (node_modules, dist, ...) tidak ditelusuri supaya
// balasannya kecil dan relevan untuk AI.

export const EXCLUDED_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".nuxt", "coverage"])
const MAX_DEPTH = 6
const MAX_ENTRIES = 500

export type ListFilesResult =
  | { ok: true; files: string[]; truncated: boolean }
  | { ok: false; error: string }

/** Telusuri direktori di dalam proyek (default: root).
 * Symlink di dalam penelusuran tidak diikuti; target eksplisit yang
 * merupakan symlink ke direktori di dalam proyek boleh didaftar. */
export function listProjectFiles(root: string, dirInput?: string): ListFilesResult {
  const rootAbs = path.resolve(root)
  const resolved = resolveProjectDir(root, dirInput)
  if (!resolved.ok) return { ok: false, error: resolved.error }
  const targetAbs = resolved.abs

  let stat: fs.Stats
  try {
    stat = fs.statSync(targetAbs)
  } catch {
    return { ok: false, error: `dir tidak ditemukan: ${dirInput || "."}` }
  }
  if (!stat.isDirectory()) return { ok: false, error: `bukan direktori: ${dirInput}` }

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
      // file dotfile (.gitignore, .env.example) tetap ditampilkan.
      if (entry.isDirectory() && (EXCLUDED_DIRS.has(entry.name) || entry.name.startsWith("."))) continue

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

      if (files.length >= MAX_ENTRIES) {
        truncated = true
        return
      }
      files.push(isDir || linkToDir ? `${rel}/` : rel)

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
