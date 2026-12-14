import * as fs from "node:fs"
import * as path from "node:path"
import { detectWebOutDir } from "./build.ts"

// Pembersihan artefak build/cache yang dibuat builder_clean.
// Hanya direktori hasil generate yang dikenal — tidak pernah menyentuh
// source, dan tidak mengikuti symlink keluar proyek.

export interface CleanResult {
  removed: string[]
  failures: string[]
}

const CACHE_DIRS = [
  "node_modules/.vite",
  "node_modules/.cache",
  ".vite",
  ".svelte-kit",
  ".nuxt",
  ".angular/cache",
]

function toPosix(p: string): string {
  return p.split(path.sep).join("/")
}

/** Daftar target bersih: output dir web terdeteksi + cache preview/build, ter-dedupe. */
export function cleanTargets(root: string): string[] {
  const targets = [detectWebOutDir(root), ...CACHE_DIRS]
  return [...new Set(targets.map((t) => toPosix(t.replace(/\/$/, ""))))]
}

/**
 * Hapus semua target yang ada. Target yang merupakan symlink hanya
 * link-nya yang dihapus (target di luar proyek tidak disentuh), dan
 * target yang realpath-nya keluar proyek dilewati.
 */
export function cleanProject(root: string): CleanResult {
  const rootAbs = path.resolve(root)
  const removed: string[] = []
  const failures: string[] = []

  for (const rel of cleanTargets(root)) {
    const abs = path.resolve(rootAbs, rel)
    const relCheck = path.relative(rootAbs, abs)
    if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) continue

    let stat: fs.Stats
    try {
      stat = fs.lstatSync(abs)
    } catch {
      continue // tidak ada — bersih memang tidak ada
    }

    try {
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(abs)
      } else {
        // realpath induk harus tetap di dalam root (antisipasi symlink di tengah path)
        const realParent = fs.realpathSync(path.dirname(abs))
        const realRoot = fs.realpathSync(rootAbs)
        const relReal = path.relative(realRoot, realParent)
        if (relReal.startsWith("..") || path.isAbsolute(relReal)) continue
        fs.rmSync(abs, { recursive: true, force: true })
      }
      removed.push(rel.endsWith("/") ? rel : `${rel}/`)
    } catch (err) {
      failures.push(`${rel}: ${(err as Error).message}`)
    }
  }

  return { removed, failures }
}
