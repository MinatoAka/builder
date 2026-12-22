// Probe WebSocket publik yang terbatas: buka satu koneksi
// ws:// atau wss://, dengarkan selama durasi eksplisit, lalu tutup.
// Sengaja BUKAN perluasan builder_webfetch: kontrak webfetch adalah
// GET dokumen sekali jalan, sedangkan WebSocket adalah koneksi
// persisten dua arah. Di sini tidak ada reconnect, tidak ada antrean
// pesan tanpa batas, dan isi frame hanya dikembalikan bila pemanggil
// memintanya secara eksplisit (default hanya hitungan + ukuran).

export interface WsFrameSummary {
  kind: "text" | "binary" | "close" | "error";
  bytes: number;
  /** Teks frame, hanya terisi bila includePayload=true. */
  text?: string;
  truncated?: boolean;
}

export interface WsProbeResult {
  ok: boolean;
  url: string;
  connected: boolean;
  protocol: string;
  duration_ms: number;
  sent: boolean;
  frames: WsFrameSummary[];
  frames_truncated: boolean;
  error?: string;
}

const MAX_SEND_CHARS = 16384;

const MAX_DURATION_MS = 30000;
const MAX_FRAMES = 20;
const MAX_FRAME_CHARS = 4096;
const MAX_TOTAL_CHARS = 16384;

export function clampWsDurationMs(v: unknown, dflt = 5000): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : dflt;
  return Math.min(MAX_DURATION_MS, Math.max(500, n));
}

export function clampWsMaxFrames(v: unknown, dflt = 10): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : dflt;
  return Math.min(MAX_FRAMES, Math.max(1, n));
}

function summarizeFrame(data: unknown, includePayload: boolean): WsFrameSummary {
  if (typeof data === "string") {
    const truncated = data.length > MAX_FRAME_CHARS;
    return {
      kind: "text",
      bytes: Buffer.byteLength(data, "utf8"),
      ...(includePayload ? { text: truncated ? data.slice(0, MAX_FRAME_CHARS) : data, ...(truncated ? { truncated: true } : {}) } : {}),
    };
  }
  if (data instanceof ArrayBuffer) {
    return { kind: "binary", bytes: data.byteLength };
  }
  if (ArrayBuffer.isView(data)) {
    return { kind: "binary", bytes: data.byteLength };
  }
  if (Array.isArray(data)) {
    const bytes = data.reduce<number>((n, part) => n + (typeof part === "string" ? Buffer.byteLength(part, "utf8") : 0), 0);
    return { kind: "binary", bytes };
  }
  return { kind: "binary", bytes: 0 };
}

export async function probeWebSocket(opts: {
  url: string;
  durationMs?: number;
  maxFrames?: number;
  includePayload?: boolean;
  /** Satu pesan awal yang dikirim setelah open (string, atau object yang di-JSON-kan). */
  sendMessage?: string | Record<string, unknown>;
  signal?: AbortSignal;
  /** Konstruksi WebSocket untuk test; default globalThis.WebSocket. */
  WebSocketCtor?: unknown;
}): Promise<WsProbeResult> {
  const target = opts.url;
  const started = Date.now();
  const base: WsProbeResult = {
    ok: false,
    url: target,
    connected: false,
    protocol: "",
    duration_ms: 0,
    sent: false,
    frames: [],
    frames_truncated: false,
  };
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return { ...base, error: `URL tidak valid: ${target}` };
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    return { ...base, error: "hanya URL ws:// atau wss:// yang didukung (HTTP pakai builder_webfetch)" };
  }
  if (parsed.username || parsed.password) {
    return { ...base, error: "URL berkredensial tidak didukung" };
  }
  const WS = (opts.WebSocketCtor ?? (globalThis as any).WebSocket) as any;
  if (typeof WS !== "function") {
    return { ...base, error: "WebSocket tidak tersedia di runtime ini" };
  }
  if (opts.signal?.aborted) {
    return { ...base, error: "dibatalkan sebelum mulai" };
  }

  const durationMs = clampWsDurationMs(opts.durationMs);
  const maxFrames = clampWsMaxFrames(opts.maxFrames);
  const includePayload = opts.includePayload === true;
  let sendPayload: string | undefined;
  if (opts.sendMessage !== undefined) {
    try {
      sendPayload = typeof opts.sendMessage === "string" ? opts.sendMessage : JSON.stringify(opts.sendMessage);
    } catch {
      return { ...base, error: "sendMessage tidak bisa di-serialisasi ke JSON" };
    }
    if (sendPayload.length > MAX_SEND_CHARS) {
      return { ...base, error: `sendMessage terlalu besar (maks. ${MAX_SEND_CHARS} char)` };
    }
  }

  return await new Promise<WsProbeResult>((resolve) => {
    let settled = false;
    let opened = false;
    let sent = false;
    let protocol = "";
    const frames: WsFrameSummary[] = [];
    let framesTruncated = false;
    let totalChars = 0;
    let errorMessage: string | undefined;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      try {
        ws.close();
      } catch {}
      resolve({
        ok: opened && !errorMessage,
        url: target,
        connected: opened,
        protocol,
        duration_ms: Date.now() - started,
        sent,
        frames,
        frames_truncated: framesTruncated,
        ...(errorMessage ? { error: errorMessage } : {}),
      });
    };

    const timer = setTimeout(finish, durationMs);
    timer.unref?.();

    const onAbort = () => {
      errorMessage = "dibatalkan";
      finish();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    let ws: any;
    try {
      ws = new WS(target);
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
      finish();
      return;
    }

    ws.onopen = () => {
      opened = true;
      protocol = typeof ws.protocol === "string" ? ws.protocol : "";
      if (sendPayload !== undefined && !sent) {
        try {
          ws.send(sendPayload);
          sent = true;
        } catch (err) {
          if (!errorMessage) errorMessage = err instanceof Error ? err.message : String(err);
          finish();
        }
      }
    };
    ws.onmessage = (ev: any) => {
      const data = ev?.data;
      const frame = summarizeFrame(data, includePayload);
      if (frame.text !== undefined) {
        if (totalChars + frame.text.length > MAX_TOTAL_CHARS) {
          frame.text = frame.text.slice(0, Math.max(0, MAX_TOTAL_CHARS - totalChars));
          frame.truncated = true;
          framesTruncated = true;
        }
        totalChars += frame.text.length;
      }
      if (frames.length < maxFrames) {
        frames.push(frame);
      } else {
        framesTruncated = true;
      }
      if (frames.length >= maxFrames) finish();
    };
    ws.onerror = (ev: any) => {
      if (!errorMessage) errorMessage = ev?.message ? String(ev.message) : "koneksi WebSocket error";
      finish();
    };
    ws.onclose = () => {
      finish();
    };
  });
}
