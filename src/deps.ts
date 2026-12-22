import * as fs from "node:fs"
import * as path from "node:path"
import { runCommand } from "./build.ts"
import { detectPackageManager } from "./preview.ts"
import { findExecutable } from "./screenshot.ts"

// Audit dependensi web (npm/pnpm/yarn/bun) dan Go:
// - CVE/severity dari `npm audit` / `pnpm audit` / `yarn audit` /
//   `bun audit --json` bila alatnya tersedia dan registry bisa dijangkau.
// - "sudah tua" dari `npm outdated` / `pnpm outdated` / `yarn outdated`
//   / `bun outdated` (tabel pipe) dan `go list -m -u` (ada versi Update).
// Tanpa jaringan/alat, hasilnya degraded secara jujur lewat field error.

export interface DepIssue {
  package: string
  version: string
  severity: string
}

function parseVersion(v: string): number[] | undefined {
  const m = v.trim().replace(/^[v^~>=<\s]+/, "").match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/)
  if (!m) return undefined
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)]
}

export function outdatedSeverity(current: string, latest: string): string {
  const c = parseVersion(current)
  const l = parseVersion(latest)
  if (!c || !l) return "low"
  if (l[0] > c[0]) return "high"
  if (l[1] > c[1]) return "medium"
  return "low"
}

function installedVersion(root: string, pkg: string): string | undefined {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(root, "node_modules", pkg, "package.json"), "utf8"))
    return typeof p.version === "string" ? p.version : undefined
  } catch {
    return undefined
  }
}

function normalizeSeverity(s: string): string {
  const v = s.trim().toLowerCase()
  return v === "moderate" ? "medium" : v || "medium"
}

export function parseNpmAudit(text: string, root: string): DepIssue[] {
  const issues: DepIssue[] = []
  let data: any
  try {
    data = JSON.parse(text)
  } catch {
    return issues
  }
  // format v2: { vulnerabilities: { pkg: { severity, range, nodes } } }
  if (data?.vulnerabilities && typeof data.vulnerabilities === "object") {
    for (const [name, vuln] of Object.entries<any>(data.vulnerabilities)) {
      if (!vuln || name === "root") continue
      const severity = normalizeSeverity(String(vuln.severity ?? "medium"))
      const version = installedVersion(root, name) ?? String(vuln.range ?? "")
      issues.push({ package: name, version, severity })
    }
    return issues
  }
  // format pnpm lama / v1: { advisories: { id: { module_name, severity, vulnerable_versions } } }
  if (data?.advisories && typeof data.advisories === "object") {
    const byPkg = new Map<string, DepIssue>()
    for (const adv of Object.values<any>(data.advisories)) {
      const name = String(adv.module_name ?? "")
      if (!name) continue
      const severity = normalizeSeverity(String(adv.severity ?? "medium"))
      byPkg.set(name, { package: name, version: installedVersion(root, name) ?? String(adv.vulnerable_versions ?? ""), severity })
    }
    return [...byPkg.values()]
  }
  return issues
}

/**
 * Parse output audit Yarn:
 * - Classic (1.x) `yarn audit --json`: NDJSON, baris `auditAdvisory`
 *   dengan data.advisory {module_name, severity, vulnerable_versions}.
 * - Berry (2+) `yarn npm audit --json`: dokumen JSON tunggal berisi
 *   `advisories` per id (module_name/severity/vulnerable_versions)
 *   — bisa berupa seluruh stdout atau satu baris NDJSON.
 */
export function parseYarnAudit(text: string, root: string): DepIssue[] {
  const byPkg = new Map<string, DepIssue>()
  const addAdvisory = (adv: any) => {
    const name = String(adv?.module_name ?? adv?.moduleName ?? "")
    if (!name) return
    const severity = normalizeSeverity(String(adv.severity ?? "medium"))
    const version = installedVersion(root, name) ?? String(adv.vulnerable_versions ?? adv.vulnerableVersions ?? "")
    const prev = byPkg.get(name)
    if (!prev || severity === "critical" || (severity === "high" && prev.severity !== "critical")) {
      byPkg.set(name, { package: name, version, severity })
    }
  }
  const trimmed = text.trim()
  if (!trimmed) return []
  // Dokumen tunggal (Berry/advisories).
  try {
    const data = JSON.parse(trimmed)
    if (data?.advisories && typeof data.advisories === "object") {
      for (const adv of Object.values<any>(data.advisories)) addAdvisory(adv)
      return [...byPkg.values()]
    }
  } catch {}
  // NDJSON baris-per-baris (Classic).
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    if (!line.startsWith("{")) continue
    let ev: any
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    if (ev?.type === "auditAdvisory") addAdvisory(ev.data?.advisory)
    else if (ev?.advisories && typeof ev.advisories === "object") {
      for (const adv of Object.values<any>(ev.advisories)) addAdvisory(adv)
    }
  }
  return [...byPkg.values()]
}

/** Parse output `bun audit --json`: peta nama paket -> array advisory {severity, vulnerable_versions}. */
export function parseBunAudit(text: string, root: string): DepIssue[] {
  const issues: DepIssue[] = []
  let data: any
  try {
    data = JSON.parse(text.trim())
  } catch {
    return issues
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return issues
  for (const [name, advisories] of Object.entries<any>(data)) {
    if (!Array.isArray(advisories) || advisories.length === 0) continue
    let best = ""
    let range = ""
    for (const adv of advisories) {
      const sev = normalizeSeverity(String(adv?.severity ?? "medium"))
      const rank = (s: string) => (s === "critical" ? 4 : s === "high" ? 3 : s === "medium" ? 2 : 1)
      if (!best || rank(sev) > rank(best)) {
        best = sev
        range = String(adv?.vulnerable_versions ?? adv?.vulnerableVersions ?? "")
      }
    }
    issues.push({ package: name, version: installedVersion(root, name) ?? range, severity: best || "medium" })
  }
  return issues
}

/**
 * Parse `bun outdated` (tanpa --json di Bun <=1.3): tabel pipe
 * `| Package | Current | Update | Latest |`, nama bisa ber-sufiks
 * ` (dev)` dan alias `lodash3@npm:lodash`. Baris header/pembatas
 * dilewati; versi dibandingkan via semver tiga komponen sederhana.
 */
export function parseBunOutdated(text: string): DepIssue[] {
  const issues: DepIssue[] = []
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    if (!line.startsWith("|")) continue
    const cells = line.split("|").map((c) => c.trim()).filter((c, i, a) => !(i === 0 && c === "") && !(i === a.length - 1 && c === ""))
    if (cells.length < 3) continue
    if (/^-+$/.test(cells[0]) || cells[0] === "Package") continue
    let name = cells[0].replace(/\s*\(dev\)\s*$/, "")
    const alias = name.indexOf("@npm:")
    if (alias > 0) name = name.slice(alias + 5)
    const current = cells[1] ?? ""
    const latest = cells[3] ?? cells[2] ?? ""
    if (!name || !current || !latest || current === latest) continue
    issues.push({ package: name, version: current, severity: outdatedSeverity(current, latest) })
  }
  return issues
}

export function parseOutdated(text: string): DepIssue[] {
  const issues: DepIssue[] = []
  let data: any
  try {
    data = JSON.parse(text)
  } catch {
    return issues
  }
  const add = (name: string, current: string, latest: string) => {
    if (!name || !current || !latest || current === latest) return
    issues.push({ package: name, version: current, severity: outdatedSeverity(current, latest) })
  }
  if (Array.isArray(data)) {
    // npm outdated (beberapa versi) / pnpm outdated --json: array entri
    for (const e of data) {
      if (e?.name) add(String(e.name), String(e.current ?? ""), String(e.latest ?? e.wanted ?? ""))
    }
  } else if (data && typeof data === "object") {
    // npm outdated --json klasik: map nama -> { current, wanted, latest }
    for (const [name, e] of Object.entries<any>(data)) {
      if (e) add(name, String(e.current ?? ""), String(e.latest ?? e.wanted ?? ""))
    }
  }
  return issues
}

export interface GoModule {
  path: string
  version: string
}

export function parseGoMod(text: string): GoModule[] {
  const modules: GoModule[] = []
  const lines = text.split("\n")
  let inRequireBlock = false
  for (const raw of lines) {
    const line = raw.replace(/\/\/.*$/, "").trim()
    if (!line) continue
    if (/^require\s*\($/.test(line)) {
      inRequireBlock = true
      continue
    }
    if (inRequireBlock && line === ")") {
      inRequireBlock = false
      continue
    }
    const m = inRequireBlock
      ? line.match(/^(\S+)\s+(v\S+)$/)
      : line.match(/^require\s+(\S+)\s+(v\S+)$/)
    if (m) modules.push({ path: m[1], version: m[2] })
  }
  return modules
}

/** Format output `go list -m -u -f '{{.Path}}|{{.Version}}|{{.Update.Version}}' all` */
export function parseGoOutdated(text: string): DepIssue[] {
  const issues: DepIssue[] = []
  for (const raw of text.split("\n")) {
    const parts = raw.trim().split("|")
    if (parts.length !== 3) continue
    const [pkg, current, latest] = parts.map((s) => s.trim())
    if (!pkg || !current || !latest || current === latest) continue
    issues.push({ package: pkg, version: current, severity: outdatedSeverity(current, latest) })
  }
  return issues
}

/** Parse output JSON-lines govulncheck: cari event finding[]. */
export function parseGovulncheck(text: string): DepIssue[] {
  const byPkg = new Map<string, DepIssue>()
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    if (!line.startsWith("{")) continue
    let event: any
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    const trace = event?.finding?.trace
    if (!Array.isArray(trace) || !trace.length) continue
    const pkg = String(trace[0].module ?? "")
    const version = String(trace[0].version ?? "")
    if (pkg) byPkg.set(pkg, { package: pkg, version, severity: "high" })
  }
  return [...byPkg.values()]
}

async function runCapture(
  root: string,
  program: string,
  args: string[],
  signal?: AbortSignal,
): Promise<{ code: number | null; output: string; aborted: boolean } | undefined> {
  const run = await runCommand({ root, program, args, timeoutMs: 120000, signal, maxOutputChars: 2_000_000 })
  if (run.spawnError || run.aborted) return undefined
  return { code: run.code, output: run.output, aborted: run.aborted }
}

export async function auditDependencies(
  root: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; issues: DepIssue[]; error?: string }> {
  const issuesByPkg = new Map<string, DepIssue>()
  const merge = (list: DepIssue[]) => {
    for (const issue of list) {
      const prev = issuesByPkg.get(issue.package)
      if (!prev) issuesByPkg.set(issue.package, issue)
      else if ((issue.severity === "critical" || issue.severity === "high") && prev.severity !== "critical") {
        issuesByPkg.set(issue.package, issue)
      }
    }
  }

  let completed = false
  const notes: string[] = []

  // --- Web (npm/pnpm/yarn/bun) ---
  if (fs.existsSync(path.join(root, "package.json"))) {
    const manager = detectPackageManager(root)
    const managerBin = findExecutable(manager)
    if (!managerBin) {
      notes.push(`binary ${manager} tidak ditemukan di PATH untuk audit dependensi web`)
    } else if (manager === "npm" || manager === "pnpm") {
      const auditRun = await runCapture(root, manager, ["audit", "--json"], signal)
      if (auditRun?.output && auditRun.code !== null) {
        const parsed = parseNpmAudit(auditRun.output, root)
        if (parsed.length || auditRun.code === 0) {
          merge(parsed)
          completed = true
        }
      }
      const outRun = await runCapture(root, manager, ["outdated", "--json"], signal)
      if (outRun?.output) {
        const parsed = parseOutdated(outRun.output)
        // npm outdated exit 1 berarti "ada yang outdated" (sukses terdeteksi)
        if (parsed.length || outRun.code === 0) {
          merge(parsed)
          completed = true
        }
      }
      if (!completed) notes.push("audit/outdated npm/pnpm tidak menghasilkan data (jaringan atau registry tidak terjangkau?)")
    } else if (manager === "yarn") {
      // Classic: `yarn audit --json` (NDJSON). Berry: `yarn npm audit --json`.
      // Coba bentuk Berry dulu; bila gagal tanpa output, mundur ke Classic.
      let auditRun = await runCapture(root, "yarn", ["npm", "audit", "--json"], signal)
      if (!auditRun?.output) auditRun = await runCapture(root, "yarn", ["audit", "--json"], signal)
      if (auditRun?.output && auditRun.code !== null) {
        const parsed = parseYarnAudit(auditRun.output, root)
        if (parsed.length || auditRun.code === 0) {
          merge(parsed)
          completed = true
        }
      }
      const outRun = await runCapture(root, "yarn", ["outdated", "--json"], signal)
      if (outRun?.output) {
        // Yarn outdated --json tidak selalu JSON valid di semua versi;
        // parseOutdated mengembalikan [] untuk non-JSON tanpa gagal.
        const parsed = parseOutdated(outRun.output)
        if (parsed.length || outRun.code === 0) {
          merge(parsed)
          completed = true
        }
      }
      if (!completed) notes.push("audit yarn tidak menghasilkan data (jaringan atau registry tidak terjangkau?)")
    } else if (manager === "bun") {
      const auditRun = await runCapture(root, "bun", ["audit", "--json"], signal)
      if (auditRun?.output && auditRun.code !== null) {
        const parsed = parseBunAudit(auditRun.output, root)
        if (parsed.length || auditRun.code === 0) {
          merge(parsed)
          completed = true
        }
      }
      const outRun = await runCapture(root, "bun", ["outdated"], signal)
      if (outRun?.output) {
        const parsed = parseBunOutdated(outRun.output)
        if (parsed.length || outRun.code === 0) {
          merge(parsed)
          completed = true
        }
      }
      if (!completed) notes.push("audit/outdated bun tidak menghasilkan data (jaringan atau registry tidak terjangkau?)")
    } else {
      notes.push(`package manager "${manager}" tidak didukung untuk audit CVE otomatis di tool ini`)
    }
  }

  // --- Go ---
  const goModPath = path.join(root, "go.mod")
  if (fs.existsSync(goModPath)) {
    const goBin = findExecutable("go")
    if (goBin) {
      const listRun = await runCapture(root, goBin, [
        "list",
        "-m",
        "-u",
        "-f",
        "{{.Path}}|{{.Version}}|{{if .Update}}{{.Update.Version}}{{end}}",
        "all",
      ], signal)
      if (listRun?.output) {
        const parsed = parseGoOutdated(listRun.output)
        if (parsed.length || listRun.code === 0) {
          merge(parsed)
          completed = true
        }
      }
      const vulnBin = findExecutable("govulncheck")
      if (vulnBin) {
        const vulnRun = await runCapture(root, vulnBin, ["-json", "./..."], signal)
        if (vulnRun?.output) {
          const parsed = parseGovulncheck(vulnRun.output)
          if (parsed.length || vulnRun.code === 0) {
            merge(parsed)
            completed = true
          }
        }
      }
      if (!completed) notes.push("go list/govulncheck tidak menghasilkan data")
    } else {
      notes.push("binary go tidak ditemukan di PATH untuk audit dependensi Go")
    }
  }

  if (!fs.existsSync(path.join(root, "package.json")) && !fs.existsSync(goModPath)) {
    return { ok: false, issues: [], error: "tidak ditemukan package.json (web) maupun go.mod (Go) di root proyek" }
  }

  const issues = [...issuesByPkg.values()].sort((a, b) => a.package.localeCompare(b.package))
  if (!completed) {
    return { ok: false, issues, error: notes.join("; ") || "audit dependensi tidak menghasilkan data" }
  }
  return { ok: true, issues, ...(notes.length ? { error: notes.join("; ") } : {}) }
}
