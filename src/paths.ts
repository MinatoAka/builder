import * as fs from "node:fs"
import * as path from "node:path"

export type ResolveResult =
  | { ok: true; abs: string; rel: string }
  | { ok: false; error: string }

const BLOCKED_SEGMENTS = new Set(["node_modules", ".git"])

/**
 * Pastikan path tujuan berada di dalam root proyek.
 * Path relatif di-resolve terhadap root; path absolut ditolak bila di luar root.
 */
export function resolveInsideProject(root: string, input: string): ResolveResult {
  const raw = (input ?? "").trim()
  if (!raw) return { ok: false, error: "path kosong" }
  if (raw.endsWith("/") || raw.endsWith(path.sep)) return { ok: false, error: `path harus file, bukan direktori: ${input}` }

  const rootAbs = path.resolve(root)
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(rootAbs, raw)
  const rel = path.relative(rootAbs, abs)
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, error: `path di luar proyek: ${input}` }
  }
  const relPosix = rel.split(path.sep).join("/")
  if (relPosix.split("/").some((seg) => BLOCKED_SEGMENTS.has(seg))) {
    return { ok: false, error: `path diblokir (node_modules/.git): ${input}` }
  }

  // Bila direktori induk sudah ada, cek juga realpath-nya (symlink bisa lolos dari cek leksikal)
  try {
    const parentReal = fs.realpathSync(path.dirname(abs))
    const rootReal = fs.realpathSync(rootAbs)
    const check = path.relative(rootReal, path.join(parentReal, path.basename(abs)))
    if (check.startsWith("..") || path.isAbsolute(check)) {
      return { ok: false, error: `path di luar proyek (symlink): ${input}` }
    }
  } catch {
    // induk belum ada — cek leksikal di atas sudah cukup
  }

  return { ok: true, abs, rel: relPosix }
}

export function relTo(root: string, abs: string): string {
  return path.relative(path.resolve(root), path.resolve(abs)).split(path.sep).join("/")
}
