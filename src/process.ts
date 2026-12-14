import type { ChildProcess } from "node:child_process"

// Helper kill process-group bersama (preview & runCommand).
// Child di-spawn detached sebagai pemimpin group-nya sendiri, jadi
// membunuh -pid mengenai seluruh grup (package manager + tool di bawahnya).
// Batasan: proses yang melepaskan diri dari sesi (setsid) tidak tertangkap.

export function killProcessGroup(child: ChildProcess, hard = false): void {
  const signal = hard ? "SIGKILL" : "SIGTERM"
  try {
    if (child.pid) process.kill(-child.pid, signal)
    else child.kill(signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      // sudah mati
    }
  }
}

export function childAlive(child: ChildProcess | undefined): boolean {
  return !!child && child.exitCode === null && !child.killed
}
