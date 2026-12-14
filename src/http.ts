// Satu helper fetch dengan timeout (+ AbortSignal luar) untuk
// preview probe, get_errors, audit performance, CDP, dan audit web.

export async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
  init: RequestInit = {},
): Promise<Response> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  const onAbort = () => ctl.abort()
  if (init.signal?.aborted) {
    clearTimeout(timer)
    throw new Error("dibatalkan")
  }
  init.signal?.addEventListener("abort", onAbort, { once: true })
  try {
    return await fetch(url, { ...init, signal: ctl.signal })
  } finally {
    clearTimeout(timer)
    init.signal?.removeEventListener("abort", onAbort)
  }
}
