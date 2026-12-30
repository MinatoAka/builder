import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"
import { StringDecoder } from "node:string_decoder"
import { killProcessGroup } from "./process.ts"

// Test/typecheck runner terstruktur: menjalankan suite sebagai argv
// (tanpa shell) lalu melaporkan counts/durasi/baris kegagalan saja —
// output lulus yang panjang tidak pernah dimuat utuh ke konteks
// (parse berjalan streaming per baris, isi tengah dibuang saat jalan).
// Pelengkap builder_get_errors (yang menyaring error build yang sudah
// terjadi) dan kompresi teks OTF (yang tidak tahu arti pass/fail).

export type TestKind = "test" | "typecheck"

export interface TestCounts {
  passed: number | null
  failed: number | null
  skipped: number | null
  total: number | null
}

export interface TestRunReport extends TestCounts {
  ok: boolean
  kind: TestKind | string
  command: string
  code: number | null
  duration_ms: number
  timed_out: boolean
  aborted: boolean
  failures: string[]
  failures_truncated: boolean
  error?: string
}

const MAX_FAILURE_CHARS = 300

export class TestOutputCollector {
  passed = 0
  failed = 0
  skipped = 0
  failures: string[] = []
  failuresTruncated = false
  private summarySeen = false
  private maxFailures: number

  constructor(maxFailures = 20) {
    this.maxFailures = Math.max(1, Math.min(100, Math.round(maxFailures) || 20))
  }

  private recordFailure(line: string): void {
    this.failed++
    if (this.failures.length < this.maxFailures) {
      this.failures.push(line.trim().slice(0, MAX_FAILURE_CHARS))
    } else {
      this.failuresTruncated = true
    }
  }

  feed(rawLine: string): void {
    const line = rawLine.replace(/\r$/, "")
    // Ringkasan akhir runner (jest/vitest/pytest) lebih otoritatif
    // daripada hitungan baris per test — bila temu, pakai segmen
    // "N failed/passed/skipped" apa pun urutannya.
    const isSummary =
      (/Tests?:/.test(line) && /(passed|failed)/.test(line)) ||
      (/ in [\d.]+s\b/.test(line) && /(passed|failed)/.test(line) && /=/.test(line))
    if (isSummary) {
      let saw = false
      for (const seg of line.matchAll(/(\d+)\s+(failed|passed|skipped)\b/g)) {
        saw = true
        const n = Number(seg[1])
        if (seg[2] === "failed") this.failed = n
        else if (seg[2] === "passed") this.passed = n
        else this.skipped = n
      }
      if (saw) {
        this.summarySeen = true
        return
      }
    }

    const nodeSummary = /ℹ\s+(pass|fail|skipped)\s+(\d+)/.exec(line)
    if (nodeSummary) {
      if (nodeSummary[1] === "pass") this.passed = Number(nodeSummary[2])
      else if (nodeSummary[1] === "fail") this.failed = Number(nodeSummary[2])
      else this.skipped = Number(nodeSummary[2])
      this.summarySeen = true
      return
    }
    const tap = /#\s*(pass|fail|skipped)\s+(\d+)/.exec(line)
    if (tap) {
      if (tap[1] === "pass") this.passed = Number(tap[2])
      else if (tap[1] === "fail") this.failed = Number(tap[2])
      else this.skipped = Number(tap[2])
      this.summarySeen = true
      return
    }
    if (/^\s*--- PASS:/.test(line) || /^\s*[✓✔]\s/.test(line) || /^\s*PASS\s+\S/.test(line) || /^\s*ok\s+\S+\s+[\d.]+s/.test(line)) {
      this.passed++
      return
    }
    if (/^\s*--- SKIP:/.test(line)) {
      this.skipped++
      return
    }
    if (
      /^\s*--- FAIL:/.test(line) ||
      /^\s*FAIL\b/.test(line) ||
      /^\s*[✗✖]\s/.test(line) ||
      /^\s*×\s/.test(line) ||
      /error TS\d+:/.test(line) ||
      /^\s*panic:/.test(line) ||
      /AssertionError:/.test(line) ||
      /^\s*FAILED\b/.test(line)
    ) {
      this.recordFailure(line)
      return
    }
    // Python traceback: baris exception terakhir adalah sinyalnya.
    if (/^[A-Za-z_][\w.]*(Error|Exception):/.test(line.trim()) && !/^\s/.test(line)) {
      this.recordFailure(line)
    }
  }

  counts(): TestCounts {
    const haveAny = this.passed > 0 || this.failed > 0 || this.skipped > 0 || this.summarySeen
    return {
      passed: haveAny ? this.passed : null,
      failed: haveAny ? this.failed : null,
      skipped: this.skipped > 0 || this.summarySeen ? this.skipped : null,
      total: haveAny ? this.passed + this.failed + this.skipped : null,
    }
  }
}

export function parseTestOutput(text: string, maxFailures = 20): ReturnType<TestOutputCollector["counts"]> & { failures: string[]; failures_truncated: boolean } {
  const c = new TestOutputCollector(maxFailures)
  for (const line of text.split("\n")) c.feed(line)
  return { ...c.counts(), failures: c.failures, failures_truncated: c.failuresTruncated }
}

export function detectTestCommand(
  root: string,
  kind: TestKind,
): { argv: string[]; via: string } | { error: string } {
  const has = (rel: string) => fs.existsSync(path.join(root, rel))
  if (kind === "typecheck") {
    if (has("go.mod")) return { argv: ["go", "vet", "./..."], via: "go.mod -> go vet" }
    if (has("tsconfig.json")) {
      const localTsc = path.join(root, "node_modules", ".bin", "tsc")
      if (fs.existsSync(localTsc)) return { argv: [localTsc, "--noEmit"], via: "tsconfig.json + typescript lokal -> tsc --noEmit" }
      return { error: "tsconfig.json ada tetapi typescript tidak terpasang lokal (node_modules/.bin/tsc tidak ditemukan); pasang dulu atau kirim command argv eksplisit" }
    }
    if (has("v.mod")) return { argv: ["v", "vet"], via: "v.mod -> v vet" }
    return { error: "tidak ada go.mod/tsconfig.json/v.mod untuk typecheck; kirim command argv eksplisit" }
  }
  if (has("go.mod")) return { argv: ["go", "test", "./..."], via: "go.mod -> go test" }
  if (has("v.mod")) return { argv: ["v", "test"], via: "v.mod -> v test" }
  if (has("package.json")) {
    let pkg: any
    try {
      pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
    } catch {
      return { error: "package.json tidak bisa dibaca" }
    }
    if (pkg?.scripts?.test && typeof pkg.scripts.test === "string") {
      const mgr = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lockb") || has("bun.lock") ? "bun" : "npm"
      return { argv: [mgr, "test"], via: `package.json scripts.test -> ${mgr} test` }
    }
  }
  if (has("pytest.ini") || has("tests") || has("test")) {
    return { argv: ["python3", "-m", "pytest", "-q"], via: "konfigurasi/direktori test Python -> pytest -q" }
  }
  return { error: "tidak terdeteksi go.mod, v.mod, scripts.test, atau proyek Python; kirim command argv eksplisit" }
}

export async function runTestCommand(opts: {
  root: string
  argv: string[]
  kind: TestKind | string
  timeoutMs: number
  signal?: AbortSignal
  maxFailures?: number
}): Promise<TestRunReport> {
  const started = Date.now()
  const collector = new TestOutputCollector(opts.maxFailures ?? 20)
  const [program, ...args] = opts.argv
  const base: TestRunReport = {
    ok: false,
    kind: opts.kind,
    command: opts.argv.join(" ").slice(0, 200),
    code: null,
    duration_ms: 0,
    timed_out: false,
    aborted: false,
    failures: [],
    failures_truncated: false,
    passed: null,
    failed: null,
    skipped: null,
    total: null,
  }
  if (opts.signal?.aborted) return { ...base, aborted: true, duration_ms: Date.now() - started, error: "dibatalkan sebelum mulai" }

  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let aborted = false
    let spawnError: string | undefined
    let carry = ""
    const decOut = new StringDecoder("utf8")
    const decErr = new StringDecoder("utf8")

    const feedText = (text: string) => {
      carry += text
      let idx: number
      while ((idx = carry.indexOf("\n")) >= 0) {
        collector.feed(carry.slice(0, idx))
        carry = carry.slice(idx + 1)
      }
    }
    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      opts.signal?.removeEventListener("abort", onAbort)
      feedText(decOut.end())
      feedText(decErr.end())
      if (carry) collector.feed(carry)
      const counts = collector.counts()
      resolve({
        ...base,
        ...counts,
        ok: code === 0 && !timedOut && !aborted && !spawnError,
        code,
        duration_ms: Date.now() - started,
        timed_out: timedOut,
        aborted,
        failures: collector.failures,
        failures_truncated: collector.failuresTruncated,
        ...(spawnError ? { error: spawnError } : timedOut ? { error: `timeout ${opts.timeoutMs}ms — proses dihentikan` } : aborted ? { error: "dibatalkan" } : {}),
      })
    }

    const child = (() => {
      try {
        return spawn(program, args, {
          cwd: opts.root,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, BROWSER: "none" },
        })
      } catch (err) {
        spawnError = err instanceof Error ? err.message : String(err)
        resolve({ ...base, duration_ms: Date.now() - started, error: spawnError })
        return null
      }
    })()
    if (!child) return

    const onAbort = () => {
      if (settled) return
      aborted = true
      killProcessGroup(child)
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true })

    const timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      killProcessGroup(child)
      killTimer = setTimeout(() => killProcessGroup(child, true), 1500)
      killTimer.unref?.()
    }, Math.max(1, opts.timeoutMs))
    let killTimer: ReturnType<typeof setTimeout> | undefined

    child.stdout?.on("data", (d: Buffer) => feedText(decOut.write(d)))
    child.stderr?.on("data", (d: Buffer) => feedText(decErr.write(d)))
    child.on("error", (err) => {
      spawnError = err.message
      finish(null)
    })
    child.on("exit", (code) => {
      // Beri pipe waktu drain singkat seperti runCommand, lalu selesai —
      // grandchild yang mewarisi stdout tidak boleh menggantung suite.
      setTimeout(() => finish(code), 300).unref?.()
    })
    child.on("close", (code) => finish(code))
  })
}
