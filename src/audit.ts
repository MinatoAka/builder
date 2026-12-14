import { runInBrowser, type CdpOptions } from "./cdp.ts"

// Audit UI berbasis DOM: script dijalankan di halaman preview lewat CDP
// dan mengembalikan isu terstruktur. Script adalah JS polos (string)
// yang dievaluasi di browser — tidak boleh memakai closure/import.

export interface AuditIssue {
  type: string
  selector: string
  message: string
  [key: string]: unknown
}

export type AuditKind = "layout" | "contrast" | "accessibility"

export type AuditResult =
  | { ok: true; issues: AuditIssue[]; score?: number }
  | { ok: false; error: string }

export function parseRgb(color: string): { r: number; g: number; b: number; a: number } | undefined {
  const m = color.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:\s*[/,]\s*([\d.]+))?\s*\)/)
  if (!m) return undefined
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) }
}

function luminancePart(v: number): number {
  const s = v / 255
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
}

export function contrastRatio(fg: string, bg: string): number | undefined {
  const F = parseRgb(fg)
  const B = parseRgb(bg)
  if (!F || !B) return undefined
  const lum = (c: { r: number; g: number; b: number }) =>
    0.2126 * luminancePart(c.r) + 0.7152 * luminancePart(c.g) + 0.0722 * luminancePart(c.b)
  const l1 = lum(F)
  const l2 = lum(B)
  const hi = Math.max(l1, l2)
  const lo = Math.min(l1, l2)
  return (hi + 0.05) / (lo + 0.05)
}

const COMMON = `
const __cls = (el) => {
  if (el.id) return '#' + el.id;
  let s = el.tagName.toLowerCase();
  if (typeof el.className === 'string' && el.className.trim()) {
    s += '.' + el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).join('.');
  }
  return s;
};
const __selector = (el) => {
  const parts = [];
  let cur = el;
  while (cur && cur.nodeType === 1 && parts.length < 4) {
    parts.unshift(__cls(cur));
    if (cur.id) break;
    cur = cur.parentElement;
  }
  return parts.join(' > ');
};
const __visible = (el) => {
  const cs = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0 && r.width > 0 && r.height > 0;
};
const __directText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
const __snippet = (el) => (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
const __round = (n) => Math.round(n * 100) / 100;
`

const LAYOUT_SCRIPT = `
(() => {
${COMMON}
  const issues = [];
  const vw = window.innerWidth;
  const doc = document.documentElement;
  if (doc.scrollWidth > vw + 1) {
    issues.push({ type: 'overflow-x', selector: 'html', message: 'halaman lebih lebar dari viewport (' + doc.scrollWidth + 'px > ' + vw + 'px)' });
  }
  const els = [...document.querySelectorAll('*')].filter((el) => __visible(el));
  const candidates = [];
  for (const el of els) {
    if (el === doc || el === document.body) continue;
    const r = el.getBoundingClientRect();
    if (r.right > vw + 1 || r.left < -1) {
      issues.push({ type: 'overflow-x', selector: __selector(el), message: 'elemen melebar keluar viewport (kiri ' + __round(r.left) + 'px, kanan ' + __round(r.right) + 'px)' });
    }
    if (__directText(el)) {
      const cs = getComputedStyle(el);
      const clippedY = el.scrollHeight > el.clientHeight + 2;
      const clippedX = el.scrollWidth > el.clientWidth + 2;
      const hidden = [cs.overflow, cs.overflowX, cs.overflowY].some((v) => v === 'hidden' || v === 'auto' || v === 'scroll');
      if (hidden && (clippedY || clippedX)) {
        issues.push({ type: 'text-clipped', selector: __selector(el), message: 'teks terpotong (' + (clippedX ? 'horizontal' : 'vertikal') + '): ' + __snippet(el) });
      }
    }
    if (r.width >= 8 && r.height >= 8) candidates.push(el);
  }
  const pool = candidates.slice(0, 300);
  for (let a = 0; a < pool.length; a++) {
    for (let b = a + 1; b < pool.length; b++) {
      const A = pool[a];
      const B = pool[b];
      if (A.contains(B) || B.contains(A)) continue;
      const ra = A.getBoundingClientRect();
      const rb = B.getBoundingClientRect();
      const ix = Math.max(0, Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left));
      const iy = Math.max(0, Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top));
      const area = ix * iy;
      const smaller = Math.min(ra.width * ra.height, rb.width * rb.height);
      if (area >= 100 && smaller > 0 && area / smaller > 0.25) {
        issues.push({
          type: 'overlap',
          selector: __selector(A) + ' ⋂ ' + __selector(B),
          message: 'elemen bertumpuk ' + Math.round((area / smaller) * 100) + '% dari elemen terkecil',
        });
        if (issues.length >= 50) return issues;
      }
    }
  }
  return issues.slice(0, 50);
})()
`

const CONTRAST_SCRIPT = `
(() => {
${COMMON}
  const parse = (c) => {
    const m = c.match(/rgba?\\(\\s*(\\d+)[,\\s]+(\\d+)[,\\s]+(\\d+)(?:\\s*[/,]\\s*([\\d.]+))?\\s*\\)/);
    return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null;
  };
  const lumPart = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  const lum = (c) => 0.2126 * lumPart(c.r) + 0.7152 * lumPart(c.g) + 0.0722 * lumPart(c.b);
  const ratio = (f, b) => {
    const l1 = lum(f); const l2 = lum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const effectiveBg = (el) => {
    let cur = el;
    while (cur) {
      const cs = getComputedStyle(cur);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return null;
      const c = parse(cs.backgroundColor || '');
      if (c && c.a > 0) return c;
      cur = cur.parentElement;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };
  const issues = [];
  let total = 0;
  let pass = 0;
  for (const el of document.querySelectorAll('*')) {
    if (!__directText(el) || !__visible(el)) continue;
    const cs = getComputedStyle(el);
    const fg = parse(cs.color || '');
    const bg = effectiveBg(el);
    if (!fg || !bg) continue;
    total++;
    const fontSize = parseFloat(cs.fontSize || '16');
    const weight = parseInt(cs.fontWeight || '400', 10);
    const large = fontSize >= 24 || (fontSize >= 18.66 && weight >= 700);
    const required = large ? 3 : 4.5;
    const r = ratio(fg, bg);
    if (r < required) {
      issues.push({
        type: 'contrast',
        selector: __selector(el),
        message: 'kontras ' + __round(r) + ':1 di bawah ' + required + ':1 untuk ' + __snippet(el),
        ratio: __round(r),
        required,
      });
    } else {
      pass++;
    }
  }
  const score = total === 0 ? 100 : Math.round((pass / total) * 100);
  return { issues: issues.slice(0, 50), total, pass, score };
})()
`

const ACCESSIBILITY_SCRIPT = `
(() => {
${COMMON}
  const issues = [];
  const interactive = 'a[href], button, input, select, textarea, [role="button"], [role="tab"]';
  for (const el of document.querySelectorAll(interactive)) {
    if (!__visible(el)) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'inline') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 44 || r.height < 44) {
      issues.push({
        type: 'tap-target',
        selector: __selector(el),
        message: 'target sentuh ' + Math.round(r.width) + '×' + Math.round(r.height) + 'px di bawah 44px' + (__snippet(el) ? ': ' + __snippet(el) : ''),
        width: Math.round(r.width),
        height: Math.round(r.height),
      });
    }
  }
  for (const el of document.querySelectorAll('*')) {
    if (!__directText(el) || !__visible(el)) continue;
    const cs = getComputedStyle(el);
    const size = parseFloat(cs.fontSize || '16');
    if (size > 0 && size < 12) {
      issues.push({ type: 'font-small', selector: __selector(el), message: 'font ' + size + 'px di bawah 12px: ' + __snippet(el), fontSize: size });
    }
  }
  for (const img of document.querySelectorAll('img')) {
    if (!img.hasAttribute('alt')) {
      issues.push({ type: 'missing-alt', selector: __selector(img), message: 'gambar tanpa atribut alt: ' + (img.getAttribute('src') || '').slice(0, 60) });
    }
  }
  return issues.slice(0, 50);
})()
`

const SCRIPTS: Record<AuditKind, string> = {
  layout: LAYOUT_SCRIPT,
  contrast: CONTRAST_SCRIPT,
  accessibility: ACCESSIBILITY_SCRIPT,
}

export async function runDomAudit(kind: AuditKind, opts: Omit<CdpOptions, "expression">): Promise<AuditResult> {
  const r = await runInBrowser({ ...opts, expression: SCRIPTS[kind] })
  if (!r.ok) return { ok: false, error: r.error }

  if (kind === "contrast") {
    const v = r.value as { issues?: unknown; score?: unknown } | undefined
    const issues = Array.isArray(v?.issues) ? (v.issues as AuditIssue[]) : []
    const score = typeof v?.score === "number" ? v.score : issues.length ? 0 : 100
    return { ok: true, issues: issues.slice(0, 20), score }
  }
  const issues = Array.isArray(r.value) ? (r.value as AuditIssue[]) : []
  return { ok: true, issues: issues.slice(0, 20) }
}
