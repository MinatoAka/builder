import * as fs from "node:fs"
import * as path from "node:path"
import { detectWebOutDir } from "./build.ts"
import { isInsidePath, toPosixPath } from "./paths.ts"

// Pembersihan artefak build/cache yang dibuat builder_clean.
// Hanya direktori hasil generate yang dikenal — tidak pernah menyentuh
// source, tidak mengikuti symlink keluar proyek, dan target yang
// mencurigakan ditolak sebagai failure (bukan diam-diam dilewati).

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

// Target yang sama sekali tidak boleh dihapus walau diklaim sebagai outDir
const DENYLIST = new Set(["src", "app", "lib", "components", "pages", "public", "android", "ios", "node_modules", "package.json"])

/** Daftar target bersih: output dir web terdeteksi + cache preview/build, ter-dedupe. */
export function cleanTargets(root: string): string[] {
  const targets = [detectWebOutDir(root), ...CACHE_DIRS]
  return [...new Set(targets.map((t) => toPosixPath(t.replace(/\/$/, ""))))]
}

/**
 * Hapus semua target yang ada. Target symlink hanya link-nya yang
 * dihapus (target di luar proyek tidak disentuh). Target yang bukan
 * direktori, ada di denylist, atau realpath-nya keluar proyek ditolak
 * dan dicatat sebagai failure — diam-diam hanya untuk yang memang
 * tidak ada di disk.
 */
export function cleanProject(root: string): CleanResult {
  const rootAbs = path.resolve(root)
  const removed: string[] = []
  const failures: string[] = []

  for (const rel of cleanTargets(root)) {
    const abs = path.resolve(rootAbs, rel)
    if (abs === rootAbs || !isInsidePath(rootAbs, abs)) {
      failures.push(`${rel}: di luar proyek, dilewati`)
      continue
    }
    if (DENYLIST.has(rel)) {
      failures.push(`${rel}: masuk denylist (kemungkinan source), dilewati`)
      continue
    }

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
        if (!stat.isDirectory()) {
          failures.push(`${rel}: bukan direktori, dilewati`)
          continue
        }
        const realParent = fs.realpathSync(path.dirname(abs))
        let realRoot = rootAbs
        try {
          realRoot = fs.realpathSync(rootAbs)
        } catch {}
        const relReal = path.relative(realRoot, realParent)
        if (relReal === ".." || relReal.startsWith(".." + path.sep) || path.isAbsolute(relReal)) {
          failures.push(`${rel}: realpath induk di luar proyek, dilewati`)
          continue
        }
        fs.rmSync(abs, { recursive: true, force: true })
      }
      removed.push(`${rel}/`)
    } catch (err) {
      failures.push(`${rel}: ${(err as Error).message}`)
    }
  }

  return { removed, failures }
}
