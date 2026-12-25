import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as zlib from "node:zlib"
import { runCommand } from "./build.ts"
import { findExecutable, isExecutable } from "./screenshot.ts"

// Inspeksi APK: ukuran file, daftar permission, SDK min/target, dan
// temuan keamanan manifest. Sumber data: output `aapt2/aapt dump badging`
// bila tool Android tersedia, ditambah parser AndroidManifest.xml biner
// (AXML) murni sebagai fallback — audit tetap jalan tanpa Android SDK.

export interface ApkSdk {
  min?: number
  target?: number
}

export interface ApkInfo {
  apkMb: number
  permissions: string[]
  sdk?: ApkSdk
  /** true bila manifest benar-benar terbaca dari salah satu sumber */
  manifestRead: boolean
}

export interface ManifestExported {
  element: string
  name?: string
  exported: boolean
  implicit?: boolean
}

export interface ApkSecurityIssue {
  type: string
  severity: string
  message: string
  permission?: string
  component?: string
  source?: string
}

// Permission Android dengan protection level "dangerous" (runtime) plus
// beberapa yang berisiko tinggi walau signature/normal di atas kertas.
export const DANGEROUS_PERMISSIONS = new Set([
  "android.permission.CAMERA",
  "android.permission.RECORD_AUDIO",
  "android.permission.ACCESS_FINE_LOCATION",
  "android.permission.ACCESS_COARSE_LOCATION",
  "android.permission.READ_EXTERNAL_STORAGE",
  "android.permission.WRITE_EXTERNAL_STORAGE",
  "android.permission.READ_MEDIA_IMAGES",
  "android.permission.READ_MEDIA_VIDEO",
  "android.permission.READ_MEDIA_AUDIO",
  "android.permission.READ_MEDIA_VISUAL_USER_SELECTED",
  "android.permission.ACCESS_MEDIA_LOCATION",
  "android.permission.POST_NOTIFICATIONS",
  "android.permission.BODY_SENSORS",
  "android.permission.ACTIVITY_RECOGNITION",
  "android.permission.BLUETOOTH_CONNECT",
  "android.permission.BLUETOOTH_SCAN",
  "android.permission.NEARBY_WIFI_DEVICES",
  "android.permission.CALL_PHONE",
  "android.permission.READ_CALL_LOG",
  "android.permission.WRITE_CALL_LOG",
  "android.permission.PROCESS_OUTGOING_CALLS",
  "android.permission.READ_CONTACTS",
  "android.permission.WRITE_CONTACTS",
  "android.permission.GET_ACCOUNTS",
  "android.permission.READ_SMS",
  "android.permission.RECEIVE_SMS",
  "android.permission.SEND_SMS",
  "android.permission.RECEIVE_MMS",
  "android.permission.RECEIVE_WAP_PUSH",
  "android.permission.REQUEST_INSTALL_PACKAGES",
  "android.permission.INSTALL_PACKAGES",
  "android.permission.SYSTEM_ALERT_WINDOW",
  "android.permission.WRITE_SETTINGS",
])

function compareVersionDesc(a: string, b: string): number {
  const parse = (v: string): { nums: number[]; pre: string } => {
    const [base, pre = ""] = v.split("-", 2)
    return { nums: base.split(".").map((x) => Number(x) || 0), pre }
  }
  const pa = parse(a)
  const pb = parse(b)
  const len = Math.max(pa.nums.length, pb.nums.length)
  for (let i = 0; i < len; i++) {
    const d = (pb.nums[i] ?? 0) - (pa.nums[i] ?? 0)
    if (d !== 0) return d
  }
  // versi final di atas prerelease dari versi yang sama
  if (pa.pre === pb.pre) return 0
  if (!pa.pre) return -1
  if (!pb.pre) return 1
  return pb.pre.localeCompare(pa.pre)
}

/**
 * Cari aapt2/aapt dengan preferensi: PATH aapt2 → build-tools SDK
 * (versi tertinggi, aapt2 dulu) → PATH aapt.
 */
// --- slop sumber APK (fase sumber saja) --------------------------------------
// Padanan fase-sumber dari audit slop web untuk proyek Android: copy
// placeholder/generik di strings/layout dan emoji sebagai ikon.
// Fase render (screenshot runtime) sengaja TIDAK dikarang di sini —
// itu butuh device/emulator, yang deteksinya dilaporkan APK Studio.

export interface ApkSlopIssue {
  file: string
  line: number
  type: string
  severity: "low" | "medium"
  message: string
}

const APK_SLOP_SKIP = new Set(["build", ".git", "node_modules", ".gradle", ".dart_tool"])
const APK_SLOP_PLACEHOLDER = /\b(lorem ipsum|your text here|feature one|placeholder text|coming soon|sample text)\b/i
const APK_SLOP_GENERIC_COPY =
  /\b(seamless experience|elevate your|unlock the power|supercharge your|game-changing|revolutionize your|effortless experience|transform your|ai-powered|get started free|next-gen(?:eration)?|unleash your)\b/i
const APK_SLOP_APP_NAME = /<string\s+name="app_name">\s*(My App|Untitled|Sample App|Your App|Lorem[^<]*)\s*</i

export function scanApkSlop(rootAbs: string): { issues: ApkSlopIssue[]; truncated: boolean } {
  const issues: ApkSlopIssue[] = []
  let truncated = false
  let scanned = 0
  const stack: Array<{ abs: string; rel: string; depth: number }> = [{ abs: rootAbs, rel: "", depth: 0 }]
  const push = (file: string, line: number, type: string, severity: ApkSlopIssue["severity"], message: string) => {
    if (issues.length >= 50) {
      truncated = true
      return
    }
    issues.push({ file, line, type, severity, message })
  }
  while (stack.length) {
    const { abs, rel, depth } = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name
      const childAbs = path.join(abs, e.name)
      if (e.isDirectory()) {
        if (depth < 7 && !APK_SLOP_SKIP.has(e.name)) stack.push({ abs: childAbs, rel: childRel, depth: depth + 1 })
        continue
      }
      if (!e.isFile()) continue
      const lowerRel = childRel.toLowerCase()
      const isStrings = /(^|\/)res\/values[^/]*\/strings\.xml$/.test(lowerRel)
      const isLayout = /(^|\/)res\/layout[^/]*\/[^/]+\.xml$/.test(lowerRel)
      const isSource = /\.(kt|java|dart)$/.test(lowerRel)
      if (!isStrings && !isLayout && !isSource) continue
      if (scanned >= 300) {
        truncated = true
        break
      }
      scanned++
      let text: string
      try {
        const st = fs.statSync(childAbs)
        if (st.size > 256_000) continue
        text = fs.readFileSync(childAbs, "utf8")
      } catch {
        continue
      }
      let emojiCount = 0
      let emojiFirst = 0
      text.split("\n").forEach((lineText, idx) => {
        const line = idx + 1
        if (APK_SLOP_PLACEHOLDER.test(lineText)) push(childRel, line, "placeholder_copy", "medium", "copy placeholder di sumber APK — ganti dengan teks produk yang nyata")
        if (APK_SLOP_GENERIC_COPY.test(lineText)) push(childRel, line, "generic_ai_copy", "low", "copy generik khas AI — tulis ulang dengan suara produk sendiri")
        if (APK_SLOP_APP_NAME.test(lineText)) push(childRel, line, "generic_app_name", "low", "app_name masih generik bawaan template — beri nama produk yang nyata")
        const em = lineText.match(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu)
        if (em) {
          if (!emojiFirst) emojiFirst = line
          emojiCount += em.length
        }
      })
      if (emojiCount >= 3) push(childRel, emojiFirst, "emoji_icon", "low", `${emojiCount} emoji dalam sumber — pertimbangkan ikon bergambar yang konsisten`)
      if (truncated) break
    }
    if (truncated) break
  }
  return { issues, truncated }
}

export function findAndroidTool(): string | undefined {
  const pathAapt2 = findExecutable("aapt2")
  if (pathAapt2) return pathAapt2

  const home = os.homedir()
  const roots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    home ? path.join(home, "Android/Sdk") : undefined,
    home ? path.join(home, "Library/Android/sdk") : undefined,
  ].filter((v): v is string => !!v)

  type Cand = { path: string; version: string; isAapt2: boolean }
  const candidates: Cand[] = []
  for (const root of roots) {
    const btDir = path.join(root, "build-tools")
    let versions: string[] = []
    try {
      versions = fs.readdirSync(btDir).sort(compareVersionDesc)
    } catch {
      continue
    }
    for (const v of versions) {
      for (const [name, isAapt2] of [["aapt2", true], ["aapt", false]] as const) {
        const p = path.join(btDir, v, name)
        if (isExecutable(p)) candidates.push({ path: p, version: v, isAapt2 })
      }
    }
  }
  candidates.sort((x, y) => Number(y.isAapt2) - Number(x.isAapt2) || compareVersionDesc(x.version, y.version))
  if (candidates.length) return candidates[0].path

  return findExecutable("aapt")
}

export function parseBadging(
  text: string,
  into: { permissions: Set<string>; sdk: ApkSdk },
): boolean {
  let found = false
  for (const m of text.matchAll(/uses-permission(?:-sdk-23)?:\s*name='([^']+)'/g)) {
    into.permissions.add(m[1])
    found = true
  }
  const min = text.match(/\bsdkVersion:'(\d+)'/)
  const target = text.match(/\btargetSdkVersion:'(\d+)'/)
  if (min) {
    into.sdk.min = Number(min[1])
    found = true
  }
  if (target) {
    into.sdk.target = Number(target[1])
    found = true
  }
  return found
}

// --- pembacaan ZIP: central directory (termasuk Zip64) + satu entri ------

interface ZipEntryInfo {
  name: string
  method: number
  compSize: number
  localOffset: number
}

const MAX_MANIFEST_BYTES = 64 * 1024 * 1024
const MAX_CENTRAL_BYTES = 64 * 1024 * 1024

function readCentralDirectory(fd: number, fileSize: number): ZipEntryInfo[] | undefined {
  const tailLen = Math.min(fileSize, 66000)
  if (tailLen < 22) return undefined
  const tail = Buffer.alloc(tailLen)
  let read = 0
  while (read < tailLen) {
    const n = fs.readSync(fd, tail, read, tailLen - read, fileSize - tailLen + read)
    if (n <= 0) return undefined
    read += n
  }

  let eocd = -1
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tailLen) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return undefined

  let count = tail.readUInt16LE(eocd + 10)
  let cdSize = tail.readUInt32LE(eocd + 12)
  let cdOffset = tail.readUInt32LE(eocd + 16)

  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    // Zip64: locator 20 byte tepat sebelum EOCD menunjuk record Zip64
    const locPos = eocd - 20
    if (locPos < 0 || tail.readUInt32LE(locPos) !== 0x07064b50) return undefined
    const recOffset = Number(tail.readBigUInt64LE(locPos + 8))
    if (!Number.isSafeInteger(recOffset) || recOffset < 0 || recOffset + 56 > fileSize) return undefined
    const rec = Buffer.alloc(56)
    let r = 0
    while (r < 56) {
      const n = fs.readSync(fd, rec, r, 56 - r, recOffset + r)
      if (n <= 0) return undefined
      r += n
    }
    if (rec.readUInt32LE(0) !== 0x06064b50) return undefined
    count = Number(rec.readBigUInt64LE(32))
    cdSize = Number(rec.readBigUInt64LE(40))
    cdOffset = Number(rec.readBigUInt64LE(48))
  }

  if (!Number.isSafeInteger(cdOffset) || !Number.isSafeInteger(cdSize)) return undefined
  if (cdOffset < 0 || cdSize <= 0 || cdOffset + cdSize > fileSize || cdSize > MAX_CENTRAL_BYTES) return undefined

  const cd = Buffer.alloc(cdSize)
  let got = 0
  while (got < cdSize) {
    const n = fs.readSync(fd, cd, got, cdSize - got, cdOffset + got)
    if (n <= 0) return undefined
    got += n
  }

  const entries: ZipEntryInfo[] = []
  let off = 0
  for (let i = 0; i < count; i++) {
    if (off + 46 > cd.length || cd.readUInt32LE(off) !== 0x02014b50) break
    const method = cd.readUInt16LE(off + 10)
    let compSize = cd.readUInt32LE(off + 20)
    let uncompSize = cd.readUInt32LE(off + 24)
    const nameLen = cd.readUInt16LE(off + 28)
    const extraLen = cd.readUInt16LE(off + 30)
    const commentLen = cd.readUInt16LE(off + 32)
    let localOffset = cd.readUInt32LE(off + 42)
    const nameStart = off + 46
    if (nameStart + nameLen > cd.length) break
    const name = cd.toString("utf8", nameStart, nameStart + nameLen)

    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      // Zip64 extra field (0x0001): nilai mengikuti urutan field yang sentinel
      let p = nameStart + nameLen
      const extraEnd = p + extraLen
      while (p + 4 <= extraEnd && p + 4 <= cd.length) {
        const id = cd.readUInt16LE(p)
        const sz = cd.readUInt16LE(p + 2)
        if (id === 0x0001) {
          let q = p + 4
          if (uncompSize === 0xffffffff) {
            uncompSize = Number(cd.readBigUInt64LE(q))
            q += 8
          }
          if (compSize === 0xffffffff) {
            compSize = Number(cd.readBigUInt64LE(q))
            q += 8
          }
          if (localOffset === 0xffffffff) localOffset = Number(cd.readBigUInt64LE(q))
          break
        }
        p += 4 + sz
      }
    }
    entries.push({ name, method, compSize, localOffset })
    off += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

function extractEntry(fd: number, entry: ZipEntryInfo, fileSize: number): Buffer | undefined {
  if (entry.compSize < 0 || entry.compSize > MAX_MANIFEST_BYTES) return undefined
  if (entry.localOffset < 0 || entry.localOffset + 30 > fileSize) return undefined
  const lh = Buffer.alloc(30)
  let got = 0
  while (got < 30) {
    const n = fs.readSync(fd, lh, got, 30 - got, entry.localOffset + got)
    if (n <= 0) return undefined
    got += n
  }
  if (lh.readUInt32LE(0) !== 0x04034b50) return undefined
  const dataStart = entry.localOffset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28)
  if (dataStart + entry.compSize > fileSize) return undefined
  const comp = Buffer.alloc(entry.compSize)
  got = 0
  while (got < entry.compSize) {
    const n = fs.readSync(fd, comp, got, entry.compSize - got, dataStart + got)
    if (n <= 0) return undefined
    got += n
  }
  if (entry.method === 0) return comp
  if (entry.method === 8) {
    try {
      return zlib.inflateRawSync(comp, { maxOutputLength: MAX_MANIFEST_BYTES })
    } catch {
      return undefined
    }
  }
  return undefined
}

function withZip<T>(apkAbs: string, fn: (fd: number, fileSize: number, entries: ZipEntryInfo[]) => T): T | undefined {
  let fd: number | undefined
  try {
    fd = fs.openSync(apkAbs, "r")
    const fileSize = fs.fstatSync(fd).size
    const entries = readCentralDirectory(fd, fileSize)
    if (!entries) return undefined
    return fn(fd, fileSize, entries)
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
  }
}

export function extractZipEntry(apkAbs: string, entryName: string): Buffer | undefined {
  return withZip(apkAbs, (fd, fileSize, entries) => {
    const entry = entries.find((e) => e.name === entryName)
    return entry ? extractEntry(fd, entry, fileSize) : undefined
  })
}

export function listZipEntryNames(apkAbs: string): string[] {
  return withZip(apkAbs, (_fd, _size, entries) => entries.map((e) => e.name)) ?? []
}

// --- parser AXML (AndroidManifest.xml biner) -----------------------------

function parseStringPool(buf: Buffer, chunkOff: number, chunkSize: number): string[] {
  const rawCount = buf.readUInt32LE(chunkOff + 8)
  const count = Math.min(rawCount, Math.max(0, Math.floor((chunkSize - 28) / 4)))
  const flags = buf.readUInt32LE(chunkOff + 16)
  const stringsStart = buf.readUInt32LE(chunkOff + 20)
  const utf8 = (flags & 0x100) !== 0
  const strings: string[] = []
  const readVarLen = (pos: number): [number, number] => {
    const b = buf[pos]
    if (b & 0x80) return [((b & 0x7f) << 8) | buf[pos + 1], pos + 2]
    return [b, pos + 1]
  }
  for (let i = 0; i < count; i++) {
    let pos = chunkOff + stringsStart + buf.readUInt32LE(chunkOff + 28 + i * 4)
    if (pos < 0 || pos >= buf.length) {
      strings.push("")
      continue
    }
    try {
      if (utf8) {
        const [, afterChars] = readVarLen(pos)
        const [byteLen, dataPos] = readVarLen(afterChars)
        strings.push(buf.toString("utf8", dataPos, Math.min(buf.length, dataPos + byteLen)))
      } else {
        let len = buf.readUInt16LE(pos)
        pos += 2
        if (len & 0x8000) {
          len = ((len & 0x7fff) << 16) | buf.readUInt16LE(pos)
          pos += 2
        }
        strings.push(buf.toString("utf16le", pos, Math.min(buf.length, pos + len * 2)))
      }
    } catch {
      strings.push("")
    }
  }
  return strings
}

export interface ManifestDetails {
  permissions: string[]
  sdk: ApkSdk
  application: {
    cleartextTraffic?: boolean
    debuggable?: boolean
    networkSecurityConfig?: string
  }
  exported: ManifestExported[]
}

const COMPONENT_ELEMENTS = new Set(["activity", "activity-alias", "service", "receiver", "provider"])

function parseBoolAttr(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined
  const v = value.trim().toLowerCase()
  if (v === "true" || v === "1" || v === "-1") return true
  if (v === "false" || v === "0") return false
  return undefined
}

export function parseAndroidManifest(buf: Buffer): ManifestDetails {
  const empty: ManifestDetails = { permissions: [], sdk: {}, application: {}, exported: [] }
  if (buf.length < 8 || buf.readUInt16LE(0) !== 0x0003) return empty

  const permissions = new Set<string>()
  const sdk: ApkSdk = {}
  const application: ManifestDetails["application"] = {}
  const exported: ManifestExported[] = []
  interface Frame {
    name: string
    exported?: boolean
    componentName?: string
  }
  const stack: Frame[] = []

  let strings: string[] = []
  let offset = buf.readUInt16LE(2) || 8
  while (offset + 8 <= buf.length) {
    const type = buf.readUInt16LE(offset)
    const chunkSize = buf.readUInt32LE(offset + 4)
    if (chunkSize < 8 || offset + chunkSize > buf.length) break

    if (type === 0x0001 && chunkSize >= 28) {
      try {
        strings = parseStringPool(buf, offset, chunkSize)
      } catch {
        strings = []
      }
    } else if (type === 0x0102 && strings.length && chunkSize >= 36) {
      const attrExt = offset + 16
      const nameIdx = buf.readUInt32LE(attrExt + 4)
      const element = strings[nameIdx] ?? ""
      const attrStart = buf.readUInt16LE(attrExt + 8)
      const attrSize = buf.readUInt16LE(attrExt + 10) || 20
      const attrCount = buf.readUInt16LE(attrExt + 12)
      const attrBase = attrExt + attrStart
      const attrs = new Map<string, string>()
      for (let a = 0; a < attrCount; a++) {
        const at = attrBase + a * attrSize
        if (at + 20 > offset + chunkSize) break
        const aName = strings[buf.readUInt32LE(at + 4)] ?? ""
        const rawIdx = buf.readUInt32LE(at + 8)
        const dataType = buf[at + 15]
        const data = buf.readUInt32LE(at + 16)
        let value: string | undefined
        if (rawIdx !== 0xffffffff && strings[rawIdx] !== undefined) value = strings[rawIdx]
        else if (dataType === 0x03) value = strings[data]
        else if (dataType === 0x10) value = String(buf.readInt32LE(at + 16))
        else if (dataType === 0x11) value = String(data)
        else if (dataType === 0x12) value = data !== 0 ? "true" : "false"
        if (aName) attrs.set(aName, value ?? "")
      }

      const parent = stack[stack.length - 1]
      if (element === "intent-filter" && parent && COMPONENT_ELEMENTS.has(parent.name) && parent.exported === undefined) {
        exported.push({ element: parent.name, name: parent.componentName, exported: true, implicit: true })
      }
      if ((element === "uses-permission" || element === "uses-permission-sdk-23") && attrs.get("name")) {
        permissions.add(attrs.get("name")!)
      } else if (element === "uses-sdk") {
        const min = Number(attrs.get("minSdkVersion"))
        const target = Number(attrs.get("targetSdkVersion"))
        if (attrs.has("minSdkVersion") && Number.isFinite(min) && min > 0) sdk.min = min
        if (attrs.has("targetSdkVersion") && Number.isFinite(target) && target > 0) sdk.target = target
      } else if (element === "application") {
        const ct = parseBoolAttr(attrs.get("usesCleartextTraffic"))
        const db = parseBoolAttr(attrs.get("debuggable"))
        if (ct !== undefined) application.cleartextTraffic = ct
        if (db !== undefined) application.debuggable = db
        if (attrs.get("networkSecurityConfig")) application.networkSecurityConfig = attrs.get("networkSecurityConfig")
      }

      let frame: Frame = { name: element }
      if (COMPONENT_ELEMENTS.has(element)) {
        const exp = parseBoolAttr(attrs.get("exported"))
        frame = { name: element, exported: exp, componentName: attrs.get("name") }
        if (exp === true) exported.push({ element, name: attrs.get("name"), exported: true })
      }
      stack.push(frame)
    } else if (type === 0x0103 && strings.length && chunkSize >= 20) {
      const name = strings[buf.readUInt32LE(offset + 16)] ?? ""
      for (let sIdx = stack.length - 1; sIdx >= 0; sIdx--) {
        if (stack[sIdx].name === name) {
          stack.length = sIdx
          break
        }
      }
    }
    offset += chunkSize
  }
  return { permissions: [...permissions], sdk, application, exported }
}

// --- inspeksi penuh -------------------------------------------------------

export async function inspectApk(
  apkAbs: string,
  opts: { signal?: AbortSignal; sizeBytes?: number } = {},
): Promise<ApkInfo> {
  const size = opts.sizeBytes ?? fs.statSync(apkAbs).size
  const permissions = new Set<string>()
  const sdk: ApkSdk = {}
  let manifestRead = false

  const tool = findAndroidTool()
  if (tool) {
    try {
      const run = await runCommand({
        root: path.dirname(apkAbs),
        program: tool,
        args: ["dump", "badging", apkAbs],
        timeoutMs: 30000,
        signal: opts.signal,
        maxOutputChars: 1_000_000,
      })
      if (run.output && parseBadging(run.output, { permissions, sdk })) manifestRead = true
    } catch {
      // lanjut ke parser AXML
    }
  }

  try {
    const manifest = extractZipEntry(apkAbs, "AndroidManifest.xml")
    if (manifest) {
      const parsed = parseAndroidManifest(manifest)
      manifestRead = true
      for (const p of parsed.permissions) permissions.add(p)
      if (sdk.min === undefined && parsed.sdk.min !== undefined) sdk.min = parsed.sdk.min
      if (sdk.target === undefined && parsed.sdk.target !== undefined) sdk.target = parsed.sdk.target
    }
  } catch {
    // file bukan ZIP yang valid — permissions/sdk dibiarkan kosong
  }

  const info: ApkInfo = {
    apkMb: Math.round((size / (1024 * 1024)) * 100) / 100,
    permissions: [...permissions].sort(),
    manifestRead,
  }
  if (sdk.min !== undefined || sdk.target !== undefined) info.sdk = sdk
  return info
}

export interface ApkSecurityResult {
  permissions: string[]
  dangerousPermissions: string[]
  sdk?: ApkSdk
  issues: ApkSecurityIssue[]
  manifestRead: boolean
}

/** Audit keamanan manifest APK: permission berbahaya, exported, cleartext, debuggable. */
export function inspectApkSecurity(apkAbs: string): ApkSecurityResult {
  const empty: ApkSecurityResult = { permissions: [], dangerousPermissions: [], issues: [], manifestRead: false }
  const manifest = extractZipEntry(apkAbs, "AndroidManifest.xml")
  if (!manifest) return empty
  const parsed = parseAndroidManifest(manifest)
  const issues: ApkSecurityIssue[] = []

  const dangerousPermissions = parsed.permissions.filter((p) => DANGEROUS_PERMISSIONS.has(p)).sort()
  for (const p of dangerousPermissions) {
    issues.push({ type: "dangerous_permission", severity: "high", permission: p, message: `permission berbahaya: ${p}` })
  }

  if (parsed.application.cleartextTraffic === true) {
    issues.push({ type: "cleartext", severity: "high", message: "usesCleartextTraffic=true pada elemen application" })
  }

  // network security config: cari cleartextTrafficPermitted=true di XML terkait
  const entryNames = listZipEntryNames(apkAbs)
  const xmlEntries = entryNames.filter((n) => /^res\/xml\/[^/]+\.xml$/i.test(n))
  let configEntries = xmlEntries
  const ref = parsed.application.networkSecurityConfig
  if (ref) {
    const base = ref.replace(/^@xml\//, "").replace(/\.xml$/, "").split("/").pop() ?? ""
    const derived = `res/xml/${base}.xml`
    if (xmlEntries.includes(derived)) configEntries = [derived]
  }
  for (const entry of configEntries) {
    const data = extractZipEntry(apkAbs, entry)
    if (!data) continue
    if (/cleartextTrafficPermitted\s*=\s*["']true["']/i.test(data.toString("utf8"))) {
      issues.push({
        type: "cleartext",
        severity: "high",
        source: entry,
        message: `network security config ${entry} mengizinkan cleartextTrafficPermitted`,
      })
    }
  }

  if (parsed.application.debuggable === true) {
    issues.push({ type: "debuggable", severity: "high", message: "android:debuggable=true masih menyala" })
  }

  for (const c of parsed.exported) {
    issues.push({
      type: "exported_component",
      severity: c.implicit ? "medium" : "high",
      component: c.name ? `${c.element}:${c.name}` : c.element,
      message: c.implicit
        ? `${c.element} terdedeksi exported implisit lewat intent-filter tanpa android:exported eksplisit`
        : `${c.element} dinyatakan android:exported=true`,
    })
  }

  const result: ApkSecurityResult = {
    permissions: [...parsed.permissions].sort(),
    dangerousPermissions,
    issues,
    manifestRead: true,
  }
  if (parsed.sdk.min !== undefined || parsed.sdk.target !== undefined) result.sdk = parsed.sdk
  return result
}
