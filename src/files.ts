import * as fs from "node:fs"
import * as path from "node:path"

// Daftar file proyek untuk builder_list_files: path relatif terhadap root,
// direktori berat (node_modules, dist, ...) tidak ditelusuri supaya
// balasannya kecil dan relevan untuk AI.

const EXCLUDED_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".nuxt", "coverage"])
const MAX_DEPTH = 6
const MAX_ENTRIES = 500

export type ListFilesResult =
  | { ok: true; files: string[]; truncated: boolean }
  | { ok: false; error: string }

function toPosix(p: string): string {
  return p.split(path.sep).join("/")
}

/** Telusuri direktori di dalam proyek (default: root) tanpa mengikuti symlink. */
export function listProjectFiles(root: string, dirInput?: string): ListFilesResult {
  const rootAbs = path.resolve(root)
  const raw = (dirInput ?? "").trim()
  const targetAbs = raw ? path.resolve(rootAbs, raw) : rootAbs
  const relToRoot = path.relative(rootAbs, targetAbs)
  if (relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) {
    return { ok: false, error: `dir di luar proyek: ${dirInput}` }
  }
  const relPosix = toPosix(relToRoot)
  if (relPosix && relPosix.split("/").some((seg) => EXCLUDED_DIRS.has(seg))) {
    return { ok: false, error: `dir diblokir (node_modules/.git/dist/build): ${dirInput}` }
  }

  let stat: fs.Stats
  try {
    // realpath: direktori symlink yang lolos dari cek leksikal tetap tertahan
    const realTarget = fs.realpathSync(targetAbs)
    const realRoot = fs.realpathSync(rootAbs)
    const relReal = path.relative(realRoot, realTarget)
    if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
      return { ok: false, error: `dir di luar proyek (symlink): ${dirInput}` }
    }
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
      const rel = toPosix(path.relative(rootAbs, abs))
      const isDir = entry.isDirectory()

      if (files.length >= MAX_ENTRIES) {
        truncated = true
        return
      }
      files.push(isDir ? `${rel}/` : rel)

      // Symlink tidak ditelusuri — cukup namanya yang tercatat.
      if (isDir && depth < MAX_DEPTH && !entry.isSymbolicLink()) walk(abs, depth + 1)
    }
  }

  walk(targetAbs, 0)
  files.sort()
  return { ok: true, files, truncated }
}
