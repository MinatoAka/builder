import type { BuilderError } from "./errors.ts"

// Validator XML ringkas khusus SVG: keseimbangan tag, atribut ber-quote,
// entitas valid, satu elemen root — cukup untuk menangkap file rusak
// sebelum preview, dengan nomor baris. Bukan parser XML penuh.

interface OpenTag {
  name: string
  line: number
}

const NAME_CORE = "[\\p{L}_][\\p{L}\\p{N}_:.-]*"
const NAME_RE = new RegExp(`^${NAME_CORE}`, "u")
const CLOSE_RE = new RegExp(`^</\\s*(${NAME_CORE})\\s*>`, "u")
const PREDEFINED_ENTITIES = new Set(["amp", "lt", "gt", "quot", "apos"])

function isValidXmlChar(cp: number): boolean {
  return cp === 0x9 || cp === 0xa || cp === 0xd || (cp >= 0x20 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0x10ffff)
}

export function validateXml(
  content: string,
  relPath: string,
  opts: { requireSvgRoot?: boolean } = {},
): BuilderError[] {
  const text = content.startsWith("\uFEFF") ? content.slice(1) : content
  const err = (line: number, message: string): BuilderError[] => [{ file: relPath, line, message }]

  // posisi awal tiap baris untuk lineAt(index) via binary search
  const lineStarts = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") lineStarts.push(i + 1)
  const lineAt = (index: number): number => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (lineStarts[mid] <= index) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }

  const checkEntities = (segment: string, segmentStart: number): BuilderError[] => {
    // Pindai segmen asli: setiap '&' harus memulai entitas predefined atau
    // referensi numerik yang menunjuk karakter XML yang valid.
    for (let p = 0; p < segment.length; p++) {
      if (segment[p] !== "&") continue
      const m = segment.slice(p).match(/^&(#x[0-9a-fA-F]+|#\d+|[A-Za-z][\w.-]*);/)
      if (!m) return err(lineAt(segmentStart + p), "entitas tidak valid (& harus ditulis &amp; atau &nama;)")
      const body = m[1]
      if (body.startsWith("#")) {
        const cp = body[1] === "x" ? parseInt(body.slice(2), 16) : Number(body.slice(1))
        if (!isValidXmlChar(cp)) return err(lineAt(segmentStart + p), `referensi karakter &${body}; di luar rentang karakter XML`)
      } else if (!PREDEFINED_ENTITIES.has(body)) {
        return err(lineAt(segmentStart + p), `entitas &${body}; tidak dikenal (tanpa DTD hanya amp/lt/gt/quot/apos)`)
      }
      p += m[0].length - 1
    }
    return []
  }

  const stack: OpenTag[] = []
  let rootSeen = false
  let doctypeSeen = false
  let i = 0

  while (i < text.length) {
    if (text.startsWith("<?", i)) {
      if (i > 0 && /^<\?xml(?=[\s?>])/i.test(text.slice(i))) {
        return err(lineAt(i), "deklarasi <?xml …?> hanya boleh di awal dokumen")
      }
      const end = text.indexOf("?>", i + 2)
      if (end < 0) return err(lineAt(i), "processing instruction tidak ditutup (?> tidak ditemukan)")
      i = end + 2
      continue
    }
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4)
      if (end < 0) return err(lineAt(i), "komentar tidak ditutup (-->)")
      if (text.slice(i + 4, end).includes("--")) {
        return err(lineAt(i), "isi komentar tidak boleh mengandung '--'")
      }
      i = end + 3
      continue
    }
    if (text.startsWith("<![CDATA[", i)) {
      if (stack.length === 0) return err(lineAt(i), "CDATA di luar elemen root")
      const end = text.indexOf("]]>", i + 9)
      if (end < 0) return err(lineAt(i), "CDATA tidak ditutup (]]>)")
      i = end + 3
      continue
    }
    if (text.startsWith("<!", i)) {
      if (rootSeen) return err(lineAt(i), "DOCTYPE/deklarasi harus sebelum elemen root")
      if (!/^<!doctype/i.test(text.slice(i, i + 9))) return err(lineAt(i), "deklarasi tidak dikenal (hanya DOCTYPE yang didukung di sini)")
      if (doctypeSeen) return err(lineAt(i), "DOCTYPE ganda")
      doctypeSeen = true
      // pindai sampai ">" di luar quote dan di luar subset internal [ ... ]
      let j = i + 2
      let quote = ""
      let bracketDepth = 0
      let closed = false
      while (j < text.length) {
        const c = text[j]
        if (quote) {
          if (c === quote) quote = ""
        } else if (c === '"' || c === "'") quote = c
        else if (c === "[") bracketDepth++
        else if (c === "]") bracketDepth--
        else if (c === ">" && bracketDepth <= 0) {
          closed = true
          break
        }
        j++
      }
      if (!closed) return err(lineAt(i), "deklarasi <!...> tidak ditutup")
      i = j + 1
      continue
    }
    if (text.startsWith("</", i)) {
      const m = text.slice(i).match(CLOSE_RE)
      if (!m) return err(lineAt(i), "tag penutup tidak valid")
      const name = m[1]
      const top = stack[stack.length - 1]
      if (!top) return err(lineAt(i), `tag penutup </${name}> tanpa elemen pembuka`)
      if (top.name !== name) {
        return err(lineAt(i), `tag penutup </${name}> tidak cocok, diharapkan </${top.name}> (dibuka baris ${top.line})`)
      }
      stack.pop()
      i += m[0].length
      continue
    }
    if (text[i] === "<") {
      const tagLine = lineAt(i)
      const m = text.slice(i).match(new RegExp(`^<(${NAME_CORE})`, "u"))
      if (!m) return err(tagLine, "tag tidak valid setelah '<'")
      const name = m[1]
      let j = i + m[0].length
      const attrs = new Set<string>()
      let selfClosing = false
      let tagClosed = false
      while (j < text.length) {
        const beforeWs = j
        while (j < text.length && /\s/.test(text[j])) j++
        if (attrs.size > 0 && j === beforeWs && !text.startsWith("/>", j) && text[j] !== ">") {
          return err(lineAt(j), `atribut pada <${name}> harus dipisahkan spasi`)
        }
        if (text.startsWith("/>", j)) {
          selfClosing = true
          tagClosed = true
          j += 2
          break
        }
        if (text[j] === ">") {
          tagClosed = true
          j++
          break
        }
        const am = text.slice(j).match(NAME_RE)
        if (!am) return err(lineAt(j), `atribut tidak valid pada <${name}>`)
        const attrName = am[0]
        if (attrs.has(attrName)) return err(lineAt(j), `atribut ${attrName} ganda pada <${name}>`)
        attrs.add(attrName)
        j += attrName.length
        while (j < text.length && /\s/.test(text[j])) j++
        if (text[j] !== "=") return err(lineAt(j), `atribut ${attrName} pada <${name}> tanpa nilai`)
        j++
        while (j < text.length && /\s/.test(text[j])) j++
        const q = text[j]
        if (q !== '"' && q !== "'") return err(lineAt(j), `nilai atribut ${attrName} harus ber-quote`)
        const valueStart = j + 1
        const valueEnd = text.indexOf(q, valueStart)
        if (valueEnd < 0) return err(lineAt(valueStart), `nilai atribut ${attrName} tidak ditutup`)
        const value = text.slice(valueStart, valueEnd)
        if (value.includes("<")) return err(lineAt(valueStart), `nilai atribut ${attrName} mengandung '<'`)
        const entErr = checkEntities(value, valueStart)
        if (entErr.length) return entErr
        j = valueEnd + 1
      }
      if (!tagClosed) return err(tagLine, `tag <${name}> tidak ditutup (>)`)

      if (stack.length === 0) {
        if (rootSeen) return err(tagLine, "lebih dari satu elemen root")
        rootSeen = true
        if (opts.requireSvgRoot && name.split(":").pop() !== "svg") {
          return err(tagLine, `elemen root harus <svg>, ditemukan <${name}>`)
        }
      }
      if (!selfClosing) stack.push({ name, line: tagLine })
      i = j
      continue
    }

    // teks
    const next = text.indexOf("<", i)
    const end = next < 0 ? text.length : next
    const segment = text.slice(i, end)
    if (segment.includes("]]>")) return err(lineAt(i + segment.indexOf("]]>")), "teks tidak boleh mengandung ]]> di luar CDATA")
    if (stack.length === 0 && segment.trim()) {
      return err(lineAt(i), "teks di luar elemen root")
    }
    const entErr = checkEntities(segment, i)
    if (entErr.length) return entErr
    i = end
  }

  const unclosed = stack[stack.length - 1]
  if (unclosed) return err(unclosed.line, `elemen <${unclosed.name}> tidak ditutup`)
  if (!rootSeen) return err(1, "tidak ada elemen root")
  return []
}
