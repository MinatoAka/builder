import { runInBrowser, type CdpOptions } from "./cdp.ts"

// Audit UI berbasis DOM: script dijalankan di halaman preview lewat CDP.
// Script adalah JS polos (string) yang dievaluasi di browser. Fungsi
// warna di bawah dicerminkan oleh COMMON_SCRIPT — jaga keduanya sinkron.

export interface AuditIssue {
  type: string
  selector: string
  message: string
  [key: string]: unknown
}

export type AuditKind = "layout" | "contrast" | "accessibility" | "slop"

export type AuditResult =
  | { ok: true; issues: AuditIssue[]; score?: number; total?: number; truncated?: boolean }
  | { ok: false; error: string }

export interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

export function parseRgb(color: string): Rgba | undefined {
  const m = color.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:\s*[/,]\s*([\d.]+))?\s*\)/)
  if (!m) return undefined
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) }
}

/** Komposit source-over: fg di atas bg (keduanya non-premultiplied). */
export function compositeOver(fg: Rgba, bg: Rgba): Rgba {
  const a = fg.a + bg.a * (1 - fg.a)
  if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 }
  const chan = (f: number, b: number) => (f * fg.a + b * bg.a * (1 - fg.a)) / a
  return { r: chan(fg.r, bg.r), g: chan(fg.g, bg.g), b: chan(fg.b, bg.b), a }
}

function luminancePart(v: number): number {
  const s = v / 255
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
}

function luminance(c: { r: number; g: number; b: number }): number {
  return 0.2126 * luminancePart(c.r) + 0.7152 * luminancePart(c.g) + 0.0722 * luminancePart(c.b)
}

/** Rasio kontras WCAG dengan alpha dikompositkan secara benar. */
export function contrastRatio(fgColor: string, bgColor: string): number | undefined {
  const fg = parseRgb(fgColor)
  const bgRaw = parseRgb(bgColor)
  if (!fg || !bgRaw) return undefined
  const bg = compositeOver(bgRaw, { r: 255, g: 255, b: 255, a: 1 })
  const fgC = compositeOver(fg, bg)
  const l1 = luminance(fgC)
  const l2 = luminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

const COMMON = `
const __esc = (t) => (window.CSS && CSS.escape ? CSS.escape(t) : t);
const __cls = (el) => {
  if (el.id) return '#' + __esc(el.id);
  let s = el.tagName.toLowerCase();
  if (typeof el.className === 'string' && el.className.trim()) {
    s += '.' + el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).map(__esc).join('.');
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
const __parseColor = (c) => {
  const m = (c || '').match(/rgba?\\(\\s*(\\d+)[,\\s]+(\\d+)[,\\s]+(\\d+)(?:\\s*[/,]\\s*([\\d.]+))?\\s*\\)/);
  return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null;
};
const __over = (fg, bg) => {
  const a = fg.a + bg.a * (1 - fg.a);
  if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  const ch = (f, b) => (f * fg.a + b * bg.a * (1 - fg.a)) / a;
  return { r: ch(fg.r, bg.r), g: ch(fg.g, bg.g), b: ch(fg.b, bg.b), a };
};
`

const LAYOUT_SCRIPT = `
(() => {
${COMMON}
  const issues = [];
  let totalIssues = 0;
  const push = (issue) => {
    totalIssues++;
    if (issues.length < 50) issues.push(issue);
  };
  const vw = window.innerWidth;
  const doc = document.documentElement;
  if (doc.scrollWidth > vw + 1) {
    push({ type: 'overflow-x', selector: 'html', message: 'halaman lebih lebar dari viewport (' + doc.scrollWidth + 'px > ' + vw + 'px)' });
  }
  // satu kali pengukuran per elemen, dipakai ulang oleh semua pemeriksaan
  const records = [];
  for (const el of document.querySelectorAll('*')) {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0 || r.width <= 0 || r.height <= 0) continue;
    records.push({ el, cs, r });
  }
  const clippedByAncestor = (rec) => {
    let cur = rec.el.parentElement;
    while (cur) {
      const cs = getComputedStyle(cur);
      const pr = cur.getBoundingClientRect();
      const clips = cs.overflowX === 'hidden' || cs.overflowX === 'auto' || cs.overflowX === 'scroll' || cs.overflowX === 'clip';
      if (clips && pr.right <= vw + 1 && pr.left >= -1) return true;
      if (pr.right > vw + 1 || pr.left < -1) return true; // ancestor sendiri yang overflow
      cur = cur.parentElement;
    }
    return false;
  };
  const candidates = [];
  for (const rec of records) {
    const { el, cs, r } = rec;
    if (el === doc || el === document.body) continue;
    if ((r.right > vw + 1 || r.left < -1) && !clippedByAncestor(rec)) {
      push({ type: 'overflow-x', selector: __selector(el), message: 'elemen melebar keluar viewport (kiri ' + __round(r.left) + 'px, kanan ' + __round(r.right) + 'px)' });
    }
    if (__directText(el) && cs.textOverflow !== 'ellipsis') {
      const clippedY = el.scrollHeight > el.clientHeight + 2;
      const clippedX = el.scrollWidth > el.clientWidth + 2;
      const hidden = [cs.overflow, cs.overflowX, cs.overflowY].some((v) => v === 'hidden' || v === 'auto' || v === 'scroll');
      if (hidden && (clippedY || clippedX)) {
        const axis = clippedX && clippedY ? 'horizontal+vertikal' : clippedX ? 'horizontal' : 'vertikal';
        push({ type: 'text-clipped', selector: __selector(el), message: 'teks terpotong (' + axis + '): ' + __snippet(el) });
      }
    }
    if (r.width >= 8 && r.height >= 8 && cs.pointerEvents !== 'none') candidates.push(rec);
  }
  const vh = window.innerHeight;
  const pool = candidates.slice(0, 300);
  const reportedSmaller = new Set();
  for (let a = 0; a < pool.length; a++) {
    for (let b = a + 1; b < pool.length; b++) {
      const A = pool[a];
      const B = pool[b];
      if (A.el.contains(B.el) || B.el.contains(A.el)) continue;
      const ra = A.r;
      const rb = B.r;
      const ix = Math.max(0, Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left));
      const iy = Math.max(0, Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top));
      const area = ix * iy;
      const areaA = ra.width * ra.height;
      const areaB = rb.width * rb.height;
      const smaller = Math.min(areaA, areaB);
      if (!(area >= 100 && smaller > 0 && area / smaller > 0.25)) continue;
      const smallerEl = areaA <= areaB ? A.el : B.el;
      if (reportedSmaller.has(smallerEl)) continue;
      // overlay layar penuh yang disengaja (modal backdrop) bukan temuan
      const fullScreen = (x) => x.width >= vw * 0.9 && x.height >= vh * 0.9;
      if (fullScreen(ra) || fullScreen(rb)) continue;
      reportedSmaller.add(smallerEl);
      push({
        type: 'overlap',
        selector: __selector(A.el) + ' vs ' + __selector(B.el),
        message: 'elemen bertumpuk ' + Math.round((area / smaller) * 100) + '% dari elemen terkecil',
      });
    }
  }
  return { issues, total: totalIssues, truncated: totalIssues > issues.length };
})()
`

const CONTRAST_SCRIPT = `
(() => {
${COMMON}
  const lumPart = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  const lum = (c) => 0.2126 * lumPart(c.r) + 0.7152 * lumPart(c.g) + 0.0722 * lumPart(c.b);
  const effectiveBg = (el) => {
    const layers = [];
    let cur = el;
    while (cur) {
      const cs = getComputedStyle(cur);
      const c = __parseColor(cs.backgroundColor || '');
      const hasAlpha = c && c.a > 0;
      if (cs.backgroundImage && cs.backgroundImage !== 'none') {
        // gambar di lapisan ini: hanya bisa lanjut bila lapisan di atasnya sudah opak
        let acc = { r: 0, g: 0, b: 0, a: 0 };
        for (const l of layers) acc = __over(l, acc);
        if (acc.a < 1) return null;
        break;
      }
      if (hasAlpha) {
        layers.push(c);
        let acc = { r: 0, g: 0, b: 0, a: 0 };
        for (const l of layers) acc = __over(l, acc);
        if (acc.a >= 1) break;
      }
      cur = cur.parentElement;
    }
    const dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    let result = dark ? { r: 0, g: 0, b: 0, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
    for (let k = layers.length - 1; k >= 0; k--) result = __over(layers[k], result);
    return result;
  };
  const issues = [];
  let total = 0;
  let pass = 0;
  let skipped = 0;
  for (const el of document.querySelectorAll('*')) {
    if (!__directText(el) || !__visible(el)) continue;
    const cs = getComputedStyle(el);
    const fgRaw = __parseColor(cs.color || '');
    const bg = effectiveBg(el);
    if (!fgRaw || !bg) {
      skipped++;
      continue;
    }
    const fg = __over(fgRaw, bg);
    total++;
    const fontSize = parseFloat(cs.fontSize || '16');
    const weight = parseInt(cs.fontWeight || '400', 10);
    const large = fontSize >= 24 || (fontSize >= 18.66 && weight >= 700);
    const required = large ? 3 : 4.5;
    const l1 = lum(fg);
    const l2 = lum(bg);
    const r = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    if (r < required) {
      if (issues.length < 50) {
        issues.push({
          type: 'contrast',
          selector: __selector(el),
          message: 'kontras ' + __round(r) + ':1 di bawah ' + required + ':1 untuk ' + __snippet(el),
          ratio: __round(r),
          required,
        });
      }
    } else {
      pass++;
    }
  }
  const failed = total - pass;
  const score = total === 0 ? 0 : Math.round((pass / total) * 100);
  return { issues, total, pass, failed, skipped, score, truncated: failed > issues.length };
})()
`

const ACCESSIBILITY_SCRIPT = `
(() => {
${COMMON}
  const issues = [];
  const counts = { 'tap-target': 0, 'font-small': 0, 'missing-alt': 0 };
  const push = (issue) => {
    counts[issue.type] = (counts[issue.type] || 0) + 1;
    if (counts[issue.type] <= 20) issues.push(issue);
  };
  const interactive = 'a[href], button, input, select, textarea, [role="button"], [role="tab"]';
  for (const el of document.querySelectorAll(interactive)) {
    if (!__visible(el)) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'inline') continue;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (el.tagName === 'INPUT' && (type === 'checkbox' || type === 'radio')) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 44 || r.height < 44) {
      push({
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
      push({ type: 'font-small', selector: __selector(el), message: 'font ' + size + 'px di bawah 12px: ' + __snippet(el), fontSize: size });
    }
  }
  for (const img of document.querySelectorAll('img')) {
    if (!__visible(img)) continue;
    if (!img.hasAttribute('alt')) {
      push({ type: 'missing-alt', selector: __selector(img), message: 'gambar tanpa atribut alt: ' + (img.getAttribute('src') || '').slice(0, 60) });
    }
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return { issues, total, truncated: total > issues.length };
})()
`

// --- audit slop ter-render ----------------------------------------------------
// Snapshot computed-style dikumpulkan sekali di browser; aturan di bawah
// adalah fungsi murni atas snapshot itu (bisa diunit-test tanpa browser).
// Pola mengikuti katalog anti-slop (slop-detect-mcp, Honello, panduan
// frontend-design Anthropic): font default AI, gradient text, glass,
// blob blur dekoratif, radius seragam, hero terpusat, kartu identik,
// emoji ikon. Severity rendah — daftar periksa, bukan vonis selera.

export interface SlopStyleSnapshot {
  fonts: string[]
  gradientTextCount: number
  backdropBlurCount: number
  blurDecorCount: number
  radiusValues: number[]
  centeredHero: boolean
  identicalSiblings: number
  emojiIconCount: number
}

const AI_DEFAULT_FONTS = new Set(["inter", "roboto", "arial", "system-ui", "space grotesk", "geist"])

export function analyzeRenderedSlop(snap: SlopStyleSnapshot): AuditIssue[] {
  const issues: AuditIssue[] = []
  const push = (type: string, message: string) => issues.push({ type, selector: "", message })
  const defaultFont = (snap.fonts ?? []).find((f) => AI_DEFAULT_FONTS.has(String(f).trim().toLowerCase()))
  if (defaultFont) {
    push("default_ai_font", `font utama default AI "${defaultFont}" — pertimbangkan pasangan display/body yang berkarakter agar tidak terlihat generik`)
  }
  if ((snap.gradientTextCount ?? 0) >= 1) {
    push("gradient_text", `${snap.gradientTextCount} elemen teks bergardien (background-clip:text) — pola hero generik AI; pertimbangkan warna solid yang disengaja`)
  }
  if ((snap.backdropBlurCount ?? 0) >= 4) {
    push("glassmorphism_heavy", `${snap.backdropBlurCount} elemen dengan backdrop-blur — glassmorphism di mana-mana adalah tanda template AI`)
  }
  if ((snap.blurDecorCount ?? 0) >= 2) {
    push("decorative_blur_blob", `${snap.blurDecorCount} blob blur dekoratif besar — glow latar khas template AI; pertimbangkan kedalaman dari hierarki, bukan kabur`)
  }
  const radii = (snap.radiusValues ?? []).filter((n) => typeof n === "number" && n > 0)
  if (radii.length >= 10) {
    const freq = new Map<number, number>()
    for (const r of radii) freq.set(r, (freq.get(r) ?? 0) + 1)
    let bestVal = 0
    let bestCount = 0
    for (const [v, c] of freq) {
      if (c > bestCount) {
        bestCount = c
        bestVal = v
      }
    }
    if (bestVal >= 12 && bestCount / radii.length >= 0.8) {
      push("uniform_radius", `radius ${bestVal}px mendominasi ${Math.round((bestCount / radii.length) * 100)}% elemen — radius seragam di mana-mana membuat halaman terasa template`)
    }
  }
  if (snap.centeredHero) {
    push("centered_hero", "hero h1 terpusat di viewport pertama — pola landing generik; pertimbangkan komposisi asimetris yang disengaja")
  }
  if ((snap.identicalSiblings ?? 0) >= 3) {
    push("identical_card_grid", `${snap.identicalSiblings} kartu saudara identik (padding/radius/shadow sama) — grid fitur generik khas template AI`)
  }
  if ((snap.emojiIconCount ?? 0) >= 3) {
    push("emoji_icon", `${snap.emojiIconCount} emoji dipakai sebagai ikon — pertimbangkan ikon gambar yang konsisten`)
  }
  return issues
}

const SLOP_SCRIPT = `
(() => {
${COMMON}
  const fonts = new Set();
  const fontOf = (el) => {
    if (!el) return;
    const ff = (getComputedStyle(el).fontFamily || '').split(',')[0].trim().replace(/^["']|["']$/g, '').toLowerCase();
    if (ff) fonts.add(ff);
  };
  fontOf(document.body);
  for (const h of document.querySelectorAll('h1, h2, h3')) fontOf(h);
  let gradientTextCount = 0;
  let backdropBlurCount = 0;
  let blurDecorCount = 0;
  let emojiIconCount = 0;
  const radiusValues = [];
  const els = [...document.querySelectorAll('*')].filter((el) => __visible(el)).slice(0, 400);
  for (const el of els) {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const clip = cs.webkitBackgroundClip || cs.backgroundClip || '';
    if (clip === 'text' && (cs.backgroundImage || '').includes('gradient')) gradientTextCount++;
    if ((cs.backdropFilter || '').includes('blur')) backdropBlurCount++;
    const fm = (cs.filter || '').match(/blur\\((\\d+)px\\)/);
    if (fm && Number(fm[1]) >= 24 && r.width >= 80 && r.height >= 80) blurDecorCount++;
    const rad = parseFloat(cs.borderTopLeftRadius || '0');
    if (rad > 0) radiusValues.push(Math.round(rad));
    if (__directText(el)) {
      const t = (el.textContent || '').trim();
      if (t && t.length <= 6 && /[\\u{1F300}-\\u{1FAFF}\\u2600-\\u27BF]/u.test(t) && parseFloat(cs.fontSize || '16') <= 28) emojiIconCount++;
    }
  }
  let centeredHero = false;
  const h1 = document.querySelector('h1');
  if (h1 && __visible(h1)) {
    const cs = getComputedStyle(h1);
    const r = h1.getBoundingClientRect();
    if (cs.textAlign === 'center' && r.top < window.innerHeight) centeredHero = true;
  }
  let identicalSiblings = 0;
  for (const parent of document.querySelectorAll('*')) {
    if (!parent.children || parent.children.length < 3) continue;
    const groups = new Map();
    for (const child of parent.children) {
      const cs = getComputedStyle(child);
      const sig = cs.padding + '|' + cs.borderTopLeftRadius + '|' + cs.boxShadow;
      groups.set(sig, (groups.get(sig) || 0) + 1);
    }
    for (const n of groups.values()) if (n > identicalSiblings) identicalSiblings = n;
  }
  return { fonts: [...fonts], gradientTextCount, backdropBlurCount, blurDecorCount, radiusValues: radiusValues.slice(0, 200), centeredHero, identicalSiblings, emojiIconCount };
})()
`

const SCRIPTS: Record<AuditKind, string> = {
  layout: LAYOUT_SCRIPT,
  contrast: CONTRAST_SCRIPT,
  accessibility: ACCESSIBILITY_SCRIPT,
  slop: SLOP_SCRIPT,
}

function isIssueArray(v: unknown): v is AuditIssue[] {
  return Array.isArray(v) && v.every((i) => i && typeof i === "object" && typeof (i as any).type === "string")
}

export async function runDomAudit(kind: AuditKind, opts: Omit<CdpOptions, "expression">): Promise<AuditResult> {
  const r = await runInBrowser({ ...opts, expression: SCRIPTS[kind] })
  if (!r.ok) return { ok: false, error: r.error }
  const v = r.value as any

  if (kind === "contrast") {
    if (!v || typeof v.score !== "number" || typeof v.total !== "number" || !isIssueArray(v.issues)) {
      return { ok: false, error: "hasil audit browser tidak valid (skor/total tidak terbaca)" }
    }
    const out: AuditResult = { ok: true, issues: v.issues.slice(0, 20), score: v.score, total: v.total }
    if (v.truncated || v.issues.length > 20) out.truncated = true
    return out
  }

  if (kind === "slop") {
    if (
      !v ||
      !Array.isArray(v.fonts) ||
      typeof v.gradientTextCount !== "number" ||
      typeof v.backdropBlurCount !== "number" ||
      typeof v.blurDecorCount !== "number" ||
      !Array.isArray(v.radiusValues) ||
      typeof v.centeredHero !== "boolean" ||
      typeof v.identicalSiblings !== "number" ||
      typeof v.emojiIconCount !== "number"
    ) {
      return { ok: false, error: "hasil audit slop browser tidak valid (snapshot gaya tidak terbaca)" }
    }
    const issues = analyzeRenderedSlop(v as SlopStyleSnapshot)
    const out: AuditResult = { ok: true, issues: issues.slice(0, 20), total: issues.length }
    if (issues.length > 20) out.truncated = true
    return out
  }

  if (!v || !isIssueArray(v.issues)) {
    return { ok: false, error: "hasil audit browser tidak valid (daftar isu tidak terbaca)" }
  }
  const out: AuditResult = {
    ok: true,
    issues: v.issues.slice(0, 20),
    total: typeof v.total === "number" ? v.total : v.issues.length,
  }
  if (v.truncated || v.issues.length > 20) out.truncated = true
  return out
}
