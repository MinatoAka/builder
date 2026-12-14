import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as zlib from "node:zlib"
import { runCommand } from "./build.ts"

// Inspeksi APK: ukuran file, daftar permission, SDK min/target.
// Sumber data: output `aapt2/aapt dump badging` bila tool Android tersedia,
// ditambah parser AndroidManifest.xml biner (AXML) murni sebagai fallback
// (ZIP central directory + string pool + atribut start-element).

export interface ApkSdk {
  min?: number
  target?: number
}

export interface ApkInfo {
  apkMb: number
  permissions: string[]
  sdk?: ApkSdk
}

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK)
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function findOnPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const p = path.join(dir, name)
    if (isExecutable(p)) return p
  }
  return undefined
}

function findAndroidTool(): string | undefined {
  for (const name of ["aapt2", "aapt"]) {
    const onPath = findOnPath(name)
    if (onPath) return onPath
  }
  const home = process.env.HOME ?? osHome()
  const roots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    home ? path.join(home, "Android/Sdk") : undefined,
    home ? path.join(home, "Library/Android/sdk") : undefined,
  ].filter((v): v is string => !!v)
  for (const root of roots) {
    const btDir = path.join(root, "build-tools")
    let versions: string[] = []
    try {
      versions = fs.readdirSync(btDir).sort().reverse()
    } catch {
      continue
    }
    for (const v of versions) {
      for (const name of ["aapt2", "aapt"]) {
        const p = path.join(btDir, v, name)
        if (isExecutable(p)) return p
      }
    }
  }
  return undefined
}

function osHome(): string | undefined {
  try {
    return os.homedir()
  } catch {
    return undefined
  }
}

function parseBadging(text: string, into: { permissions: Set<string>; sdk: ApkSdk }): void {
  for (const m of text.matchAll(/uses-permission:\s*name='([^']+)'/g)) into.permissions.add(m[1])
  const min = text.match(/\bsdkVersion:'(\d+)'/)
  const target = text.match(/\btargetSdkVersion:'(\d+)'/)
  if (min) into.sdk.min = Number(min[1])
  if (target) into.sdk.target = Number(target[1])
}

// --- pembacaan ZIP: ekstrak satu entri bernama persis -------------------

function readExact(fd: number, buf: Buffer, offset: number): void {
  let read = 0
  while (read < buf.length) {
    const n = fs.readSync(fd, buf, read, buf.length - read, offset + read)
    if (n <= 0) throw new Error("EOF tak terduga saat membaca APK")
    read += n
  }
}

function extractZipEntry(apkAbs: string, entryName: string): Buffer | undefined {
  const fd = fs.openSync(apkAbs, "r")
  try {
    const size = fs.fstatSync(fd).size
    const tailLen = Math.min(size, 66000)
    const tail = Buffer.alloc(tailLen)
    readExact(fd, tail, size - tailLen)

    let eocd = -1
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tailLen) {
        eocd = i
        break
      }
    }
    if (eocd < 0) return undefined
    const cdCount = tail.readUInt16LE(eocd + 10)
    const cdSize = tail.readUInt32LE(eocd + 12)
    const cdOffset = tail.readUInt32LE(eocd + 16)
    if (cdOffset >= size || cdSize <= 0 || cdSize > size) return undefined

    const cd = Buffer.alloc(cdSize)
    readExact(fd, cd, cdOffset)
    let off = 0
    for (let n = 0; n < cdCount; n++) {
      if (off + 46 > cd.length || cd.readUInt32LE(off) !== 0x02014b50) break
      const method = cd.readUInt16LE(off + 10)
      const compSize = cd.readUInt32LE(off + 20)
      const nameLen = cd.readUInt16LE(off + 28)
      const extraLen = cd.readUInt16LE(off + 30)
      const commentLen = cd.readUInt16LE(off + 32)
      const localOffset = cd.readUInt32LE(off + 42)
      const name = cd.toString("utf8", off + 46, off + 46 + nameLen)
      if (name === entryName) {
        const lh = Buffer.alloc(30)
        readExact(fd, lh, localOffset)
        if (lh.readUInt32LE(0) !== 0x04034b50) return undefined
        const dataStart = localOffset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28)
        const comp = Buffer.alloc(compSize)
        readExact(fd, comp, dataStart)
        if (method === 0) return comp
        if (method === 8) return zlib.inflateRawSync(comp)
        return undefined
      }
      off += 46 + nameLen + extraLen + commentLen
    }
    return undefined
  } finally {
    fs.closeSync(fd)
  }
}

// --- parser AXML (AndroidManifest.xml biner) -----------------------------

function parseStringPool(buf: Buffer, chunkOff: number): string[] {
  const count = buf.readUInt32LE(chunkOff + 8)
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
    const rel = buf.readUInt32LE(chunkOff + 28 + i * 4)
    let pos = chunkOff + stringsStart + rel
    if (pos < 0 || pos >= buf.length) {
      strings.push("")
      continue
    }
    try {
      if (utf8) {
        const [, afterChars] = readVarLen(pos)
        const [byteLen, dataPos] = readVarLen(afterChars)
        strings.push(buf.toString("utf8", dataPos, dataPos + byteLen))
        pos = dataPos + byteLen
      } else {
        let len = buf.readUInt16LE(pos)
        pos += 2
        if (len & 0x8000) {
          len = ((len & 0x7fff) << 16) | buf.readUInt16LE(pos)
          pos += 2
        }
        strings.push(buf.toString("utf16le", pos, pos + len * 2))
      }
    } catch {
      strings.push("")
    }
  }
  return strings
}

export function parseAndroidManifest(buf: Buffer): { permissions: string[]; sdk: ApkSdk } {
  const permissions = new Set<string>()
  const sdk: ApkSdk = {}
  if (buf.length < 8 || buf.readUInt16LE(0) !== 0x0003) return { permissions: [], sdk }

  let strings: string[] = []
  let offset = buf.readUInt16LE(2) || 8
  while (offset + 8 <= buf.length) {
    const type = buf.readUInt16LE(offset)
    const chunkSize = buf.readUInt32LE(offset + 4)
    if (chunkSize < 8 || offset + chunkSize > buf.length) break

    if (type === 0x0001) {
      strings = parseStringPool(buf, offset)
    } else if (type === 0x0102 && strings.length) {
      // start element: ResXMLTree_attrExt tepat setelah node header (16 byte)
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
        if (aName) attrs.set(aName, value ?? "")
      }
      if ((element === "uses-permission" || element === "uses-permission-sdk-23") && attrs.get("name")) {
        permissions.add(attrs.get("name")!)
      } else if (element === "uses-sdk") {
        const min = Number(attrs.get("minSdkVersion"))
        const target = Number(attrs.get("targetSdkVersion"))
        if (Number.isFinite(min) && attrs.has("minSdkVersion")) sdk.min = min
        if (Number.isFinite(target) && attrs.has("targetSdkVersion")) sdk.target = target
      }
    }
    offset += chunkSize
  }
  return { permissions: [...permissions], sdk }
}

// --- inspeksi penuh -------------------------------------------------------

export async function inspectApk(apkAbs: string): Promise<ApkInfo> {
  const stat = fs.statSync(apkAbs)
  const permissions = new Set<string>()
  const sdk: ApkSdk = {}

  const tool = findAndroidTool()
  if (tool) {
    try {
      const run = await runCommand({
        root: path.dirname(apkAbs),
        program: tool,
        args: ["dump", "badging", apkAbs],
        timeoutMs: 30000,
      })
      if (run.code === 0 && run.output) parseBadging(run.output, { permissions, sdk })
    } catch {
      // lanjut ke parser AXML
    }
  }

  try {
    const manifest = extractZipEntry(apkAbs, "AndroidManifest.xml")
    if (manifest) {
      const parsed = parseAndroidManifest(manifest)
      for (const p of parsed.permissions) permissions.add(p)
      if (sdk.min === undefined && parsed.sdk.min !== undefined) sdk.min = parsed.sdk.min
      if (sdk.target === undefined && parsed.sdk.target !== undefined) sdk.target = parsed.sdk.target
    }
  } catch {
    // file bukan ZIP yang valid — permissions/sdk dibiarkan kosong
  }

  const info: ApkInfo = {
    apkMb: Math.round((stat.size / (1024 * 1024)) * 100) / 100,
    permissions: [...permissions].sort(),
  }
  if (sdk.min !== undefined || sdk.target !== undefined) info.sdk = sdk
  return info
}
