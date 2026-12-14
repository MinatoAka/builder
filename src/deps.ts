import * as fs from "node:fs"
import * as path from "node:path"
import { runCommand } from "./build.ts"
import { detectPackageManager } from "./preview.ts"
import { findExecutable } from "./screenshot.ts"

// Audit dependensi web (npm/pnpm) dan Go:
// - CVE/severity dari `npm audit` / `pnpm audit` bila alatnya tersedia
//   dan registry bisa dijangkau.
// - "sudah tua" dari `npm outdated` (current < wanted/latest) dan
//   `go list -m -u` (ada versi Update).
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

  // --- Web (npm/pnpm) ---
  if (fs.existsSync(path.join(root, "package.json"))) {
    const manager = detectPackageManager(root)
    if (manager === "npm" || manager === "pnpm") {
      const auditRun = await runCapture(root, manager, ["audit", "--json"], signal)
      if (auditRun?.output && auditRun.code !== null) {
        const parsed = parseNpmAudit(auditRun.output, root)
        if (parsed.length || auditRun.code === 0) {
          merge(parsed)
          completed = true
        }
      }
      const outRun = await runCapture(root, manager, manager === "pnpm" ? ["outdated", "--json"] : ["outdated", "--json"], signal)
      if (outRun?.output) {
        const parsed = parseOutdated(outRun.output)
        // npm outdated exit 1 berarti "ada yang outdated" (sukses terdeteksi)
        if (parsed.length || outRun.code === 0) {
          merge(parsed)
          completed = true
        }
      }
      if (!completed) notes.push("audit/outdated npm/pnpm tidak menghasilkan data (jaringan atau registry tidak terjangkau?)")
    } else {
      notes.push(`package manager "${manager}" tidak didukung untuk audit CVE otomatis di tool ini (pakai npm/pnpm)`)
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
