import * as fs from "node:fs"
import * as path from "node:path"

// Satu-satunya penjaga batas proyek untuk semua tool builder:
// path tujuan harus benar-benar di dalam root — termasuk setelah
// symlink di komponen mana pun (termasuk komponen yang belum ada)
// di-resolve. Kegagalan memverifikasi = ditolak (fail-closed).

export type ResolveResult =
  | { ok: true; abs: string; rel: string }
  | { ok: false; error: string }

const BLOCKED_SEGMENTS = new Set(["node_modules", ".git"])

export function toPosixPath(p: string): string {
  return p.split(path.sep).join("/")
}

/** true bila target berada di dalam root (bukan root itu sendiri, bukan nama "..foo"). */
export function isInsidePath(rootAbs: string, targetAbs: string): boolean {
  const rel = path.relative(rootAbs, targetAbs)
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)
}

function hasBlockedSegment(relPosix: string): boolean {
  return relPosix.split("/").some((seg) => BLOCKED_SEGMENTS.has(seg.toLowerCase()))
}

function realRootOr(rootAbs: string): string {
  try {
    return fs.realpathSync(rootAbs)
  } catch {
    return rootAbs
  }
}

/**
 * Resolve path secara nyata: final-component symlink diikuti (untuk
 * pengecekan), dan komponen yang belum ada di disk diuji lewat
 * realpath leluhur terdekat yang ada. Mengembalikan path efektif
 * (setelah symlink) untuk dibandingkan dengan root nyata.
 */
function effectiveAbsPath(abs: string): string | undefined {
  let current = abs
  for (let hop = 0; hop < 8; hop++) {
    // cari leluhur terdekat yang ada (lstat: symlink putus tetap terdeteksi ada)
    let ancestor = current
    let stat: fs.Stats | undefined
    for (;;) {
      try {
        stat = fs.lstatSync(ancestor)
        break
      } catch {
        const parent = path.dirname(ancestor)
        if (parent === ancestor) return undefined
        ancestor = parent
      }
    }
    if (!stat) return undefined

    if (ancestor === current && stat.isSymbolicLink()) {
      let target: string
      try {
        target = fs.readlinkSync(current)
      } catch {
        return undefined
      }
      current = path.resolve(path.dirname(current), target)
      continue
    }

    let realAncestor: string
    try {
      realAncestor = fs.realpathSync(ancestor)
    } catch {
      return undefined
    }
    return path.join(realAncestor, path.relative(ancestor, current))
  }
  return undefined
}

function resolveAgainstRoot(root: string, input: string): ResolveResult {
  const raw = (input ?? "").trim()
  if (!raw) return { ok: false, error: "path kosong" }
  if (raw.includes("\0")) return { ok: false, error: "path mengandung karakter NUL" }
  if (raw.endsWith("/")) return { ok: false, error: `path harus file/dir, bukan diakhiri '/': ${input}` }

  const rootAbs = path.resolve(root)
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(rootAbs, raw)
  const rel = path.relative(rootAbs, abs)
  if (rel === "") return { ok: false, error: "path menunjuk root proyek itu sendiri, bukan file di dalamnya" }
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    return { ok: false, error: `path di luar proyek: ${input}` }
  }
  const relPosix = toPosixPath(rel)
  if (hasBlockedSegment(relPosix)) {
    return { ok: false, error: `path diblokir (node_modules/.git): ${input}` }
  }

  const effective = effectiveAbsPath(abs)
  if (effective === undefined) return { ok: false, error: `path tidak bisa diverifikasi: ${input}` }
  const realRoot = realRootOr(rootAbs)
  if (!isInsidePath(realRoot, effective)) {
    return { ok: false, error: `path di luar proyek (symlink): ${input}` }
  }
  const relReal = toPosixPath(path.relative(realRoot, effective))
  if (hasBlockedSegment(relReal)) {
    return { ok: false, error: `path diblokir setelah resolve symlink (node_modules/.git): ${input}` }
  }

  return { ok: true, abs, rel: relPosix }
}

/** Path tujuan file untuk write/check: wajib file di dalam proyek. */
export function resolveInsideProject(root: string, input: string): ResolveResult {
  const r = resolveAgainstRoot(root, input)
  if (!r.ok) return r
  const raw = (input ?? "").trim()
  if (!raw.endsWith("/") && !raw.endsWith(path.sep)) {
    // path seperti "src/." atau direktori yang sudah ada bukan file tujuan
    try {
      if (fs.statSync(r.abs).isDirectory()) {
        return { ok: false, error: `path harus file, bukan direktori: ${input}` }
      }
    } catch {
      // belum ada — wajar untuk file baru
    }
  }
  const rel = path.relative(path.resolve(root), r.abs)
  if (rel === "" || rel === "." ) return { ok: false, error: "path harus file di dalam proyek, bukan direktori" }
  return r
}

/** Path direktori untuk list/scan: root proyek sendiri ("") diterima. */
export function resolveProjectDir(root: string, input?: string): ResolveResult {
  const raw = (input ?? "").trim().replace(/\/+$/, "")
  if (!raw || raw === ".") {
    return { ok: true, abs: path.resolve(root), rel: "" }
  }
  const r = resolveAgainstRoot(root, raw)
  if (!r.ok) return r
  return r
}
