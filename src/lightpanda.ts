import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { findExecutable, isExecutable } from "./screenshot.ts"

// Mesin render Lightpanda untuk jalur browser builder_webfetch.
// Lightpanda (https://github.com/lightpanda-io/browser) adalah browser
// headless yang ditulis dari nol (Zig + V8), bukan fork Chromium. Ia
// berbicara CDP lewat server bawaan (`lightpanda serve --port N`):
// endpoint debugging-nya adalah WebSocket browser-level di
// webSocketDebuggerUrl dari GET /json/version, /json/list selalu
// kosong, dan halaman dibuat lewat Target.createTarget +
// Target.attachToTarget (flatten) dengan routing sessionId — bentuk
// yang berbeda dari Chrome headless (target halaman langsung di
// /json/list). Adaptasi bentuk itu hidup di cdp.ts (runInLightpanda);
// file ini hanya menemukan biner dan menyusun argumen serve.

export const LIGHTPANDA_NOT_FOUND_ERROR =
  "lightpanda tidak ditemukan (cari di PATH/~/.local/bin). Install lightpanda, atau set opsi lightpandaPath / env BUILDER_LIGHTPANDA"

/** Cari biner lightpanda: opsi eksplisit → env BUILDER_LIGHTPANDA → PATH → ~/.local/bin → path absolut umum. */
export function findLightpanda(explicit?: string): string | undefined {
  const candidates: string[] = []
  if (explicit?.trim()) candidates.push(explicit.trim())
  const envPath = process.env.BUILDER_LIGHTPANDA
  if (envPath?.trim()) candidates.push(envPath.trim())
  for (const c of candidates) {
    if (c.includes("/") || c.includes(path.sep)) {
      if (isExecutable(c)) return c
    } else {
      const found = findExecutable(c)
      if (found) return found
    }
  }
  const fromPath = findExecutable("lightpanda")
  if (fromPath) return fromPath
  // Instalasi one-liner upstream menaruh biner di ~/.local/bin, yang di
  // banyak mesin (mis. Termux) tidak masuk PATH sesi plugin.
  const homeBin = path.join(os.homedir(), ".local", "bin", "lightpanda")
  if (fs.existsSync(homeBin) && isExecutable(homeBin)) return homeBin
  for (const p of ["/usr/local/bin/lightpanda", "/usr/bin/lightpanda"]) {
    if (isExecutable(p)) return p
  }
  return undefined
}

/** Argumen server CDP Lightpanda; diekspor agar bisa ditest tanpa biner. */
export function buildLightpandaServeArgs(port: number): string[] {
  const p = Math.min(65535, Math.max(1, Math.round(port) || 9222))
  return ["serve", "--host", "127.0.0.1", "--port", String(p), "--log-level", "error"]
}
