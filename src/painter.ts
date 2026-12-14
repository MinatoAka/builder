import * as path from "node:path"
import type { BuilderError } from "./errors.ts"
import { checkSyntax, isCheckableFile } from "./syntax.ts"
import { validateXml } from "./svg.ts"

// Pemeriksa file painter/SVG yang SUDAH ada di disk (builder_write_file
// memvalidasi sebelum menulis; tool ini memvalidasi file hasil edit lain
// — misalnya dari editor luar — sebelum preview).

export interface PainterCheckResult {
  supported: boolean
  /** false = parser tidak tersedia di lingkungan ini; valid tidak boleh diklaim */
  checked: boolean
  valid: boolean
  errors: BuilderError[]
  via: string
}

export function checkPainter(content: string, relPath: string, projectRoot: string): PainterCheckResult {
  const ext = path.extname(relPath).toLowerCase()

  if (ext === ".svg" || ext === ".xml") {
    const errors = validateXml(content, relPath, { requireSvgRoot: ext === ".svg" })
    return { supported: true, checked: true, valid: errors.length === 0, errors, via: "xml" }
  }

  if (isCheckableFile(relPath)) {
    const syntax = checkSyntax(content, relPath, projectRoot)
    return {
      supported: true,
      checked: syntax.checked,
      valid: syntax.checked && syntax.errors.length === 0,
      errors: syntax.errors,
      via: syntax.via,
    }
  }

  return { supported: false, checked: false, valid: false, errors: [], via: "unsupported" }
}
