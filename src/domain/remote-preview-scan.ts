// #150 S2 D14：上传前的兼容扫描。
// 任意 HTML/SVG 属性或 CSS url() 里的根绝对引用（/…）如果既不是 base path 也不是 /sync/ →
// 挂到子路径会跳回现网；顶层含 _runs/ 也不行（那是不可变 run 的保留段）。
import { readdir, readFile, lstat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

export interface RemotePreviewScanResult {
  /** 可上传（目录有 index.html 且没有不兼容引用）。 */
  ok: boolean
  /** 有产物但 D14 不兼容。 */
  incompatible: boolean
  /** 给人看的简短原因（hover 详情用；不是主行文案）。 */
  reasons: string[]
  hasIndex: boolean
  files: number
  bytes: number
}

function allowedRootRef(value: string, basePath?: string): boolean {
  const v = value.trim()
  if (!v.startsWith('/')) return true
  // 协议相对 URL（//cdn…）不是站点根绝对引用。
  if (v.startsWith('//')) return true
  if (v.startsWith('/sync/')) return true
  if (basePath && (v === basePath || v.startsWith(`${basePath}/`))) return true
  return false
}

function recordHit(hits: string[], seen: Set<string>, value: string): void {
  const v = value.trim()
  if (!v || seen.has(v)) return
  seen.add(v)
  hits.push(v)
}

/** CSS 里 url(/…) 的根绝对引用（不以 base path 或 /sync/ 开头）。 */
export function remotePreviewCssRootRefs(css: string, basePath?: string): string[] {
  const hits: string[] = []
  const seen = new Set<string>()
  const re = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi
  for (const m of css.matchAll(re)) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? '').trim()
    if (raw.startsWith('/') && !allowedRootRef(raw, basePath)) recordHit(hits, seen, raw)
  }
  return hits
}

/** HTML（含内联 style / <style>）任意属性里的根绝对引用。 */
export function remotePreviewHtmlRootRefs(html: string, basePath?: string): string[] {
  const hits: string[] = []
  const seen = new Set<string>()
  // L1：属性扫描只看标签；去掉注释与 <script> 正文（保留开标签的 src 等属性）。
  const scanned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/(<script\b[^>]*>)[\s\S]*?(<\/script\s*>)/gi, '$1$2')
  const attrRe = /\s([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g
  for (const m of scanned.matchAll(attrRe)) {
    const name = (m[1] ?? '').toLowerCase()
    const value = m[2] ?? m[3] ?? m[4] ?? ''
    if (name === 'style') {
      for (const hit of remotePreviewCssRootRefs(value, basePath)) recordHit(hits, seen, hit)
      continue
    }
    // srcset / imagesrcset：逗号分隔的候选（候选里第一个 token 是 URL）。
    const candidates = name === 'srcset' || name === 'imagesrcset'
      ? value.split(',').map((part) => part.trim().split(/\s+/)[0] ?? '')
      : value.split(/[\s,]+/)
    for (const candidate of candidates) {
      const v = candidate.trim()
      if (v.startsWith('/') && !allowedRootRef(v, basePath)) recordHit(hits, seen, v)
    }
  }
  for (const m of scanned.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)) {
    for (const hit of remotePreviewCssRootRefs(m[1] ?? '', basePath)) recordHit(hits, seen, hit)
  }
  return hits
}

export async function remotePreviewArtifactExists(dir: string): Promise<boolean> {
  try {
    const s = await lstat(join(dir, 'index.html'))
    return s.isFile()
  } catch {
    return false
  }
}

/** 递归列出静态产物文件（不跟随 symlink）。 */
async function walk(dir: string, base = dir, out: string[] = []): Promise<string[]> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) await walk(abs, base, out)
    else if (entry.isFile()) out.push(relative(base, abs))
  }
  return out
}

/** 上传前的 D14 扫描（不修改任何文件）。 */
export async function scanRemotePreviewArtifacts(dir: string, basePath?: string): Promise<RemotePreviewScanResult> {
  let hasIndex = false
  try {
    hasIndex = (await lstat(join(dir, 'index.html'))).isFile()
  } catch {
    hasIndex = false
  }
  if (!hasIndex) {
    return { ok: false, incompatible: false, reasons: ['没有找到 index.html'], hasIndex: false, files: 0, bytes: 0 }
  }
  const reasons: string[] = []
  let topEntries: string[] = []
  try {
    topEntries = await readdir(dir)
  } catch {
    topEntries = []
  }
  if (topEntries.includes('_runs')) reasons.push('顶层含 _runs/（保留段）')
  const files = await walk(dir)
  let bytes = 0
  for (const rel of files) {
    try {
      bytes += (await lstat(join(dir, rel))).size
    } catch {
      continue
    }
    if (!/\.(?:html?|xhtml|svg|css)$/i.test(rel)) continue
    const text = await readFile(join(dir, rel), 'utf8').catch(() => undefined)
    if (text === undefined) continue
    const hits = /\.(?:css)$/i.test(rel)
      ? remotePreviewCssRootRefs(text, basePath)
      : remotePreviewHtmlRootRefs(text, basePath)
    for (const hit of hits) {
      const reason = `${rel} 里有根绝对引用 ${hit.slice(0, 120)}`
      if (!reasons.includes(reason)) reasons.push(reason)
    }
  }
  return { ok: reasons.length === 0, incompatible: reasons.length > 0, reasons: reasons.slice(0, 20), hasIndex, files: files.length, bytes }
}

export function previewPathRelative(dir: string): string {
  return relative(dir, join(dir, 'index.html')).split(sep).join('/')
}
