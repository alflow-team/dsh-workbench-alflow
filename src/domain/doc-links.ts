// 从任务正文里收集可打开的链接：Markdown 链接、裸 URL、本地文档路径。
// 原本在客户端（#20 前）。#21 迁到宿主侧供文档清单复用，#15 的 Host open_document
// 白名单校验也与 Client 共用这一份实现；客户端同名模块改为薄转发（见该文件）。
// 这里不设条数上限：上限 / 折叠交给调用方（宿主文档清单不截断；alflow-workbench.ts 的 documentsFor
// 自行 slice(0, MAX_DOCUMENTS)；客户端 collectDocLinks 包装保留原 50 条上限）。
export interface DocLink {
  href: string
  title: string
  source: 'description' | 'message' | 'round'
}

const DOC_EXT =
  'png|jpe?g|gif|webp|bmp|svg|pdf|docx?|xlsx?|pptx?|txt|md|markdown|json|ya?ml|csv|log|html?|htm|mp4|mov|avi|mkv|mp3|wav|ogg|m4a|zip|tar|gz|tgz|7z|rar|apk|ipa|exe|dmg|pkg'

const MD_LINK_RE = /\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
const URL_RE = /https?:\/\/[^\s<>()\[\]"'，。；！？、（）【】「」『』]+/g
// 目录段允许中文（\p{L}\p{N}），覆盖 docs/product/PRD-宠物养成系统.md 这类路径。
const LOCAL_RE = new RegExp(
  `(?<![\\w:])(?:file:\\/\\/)?(?:~\\/|\\.\\/|\\.\\.\\/|\\/|(?:[\\w.\\-\\p{L}\\p{N}]+\\/)+)[^\\s()<>\\[\\]"'，。；！？、（）【】「」『』\\\\]*?\\.(?:${DOC_EXT})`,
  'giu',
)
const BARE_NAME_RE = new RegExp(`(?<![\\w.\\-\\p{L}\\p{N}/])([\\w.\\-\\p{L}\\p{N}]+\\.(?:${DOC_EXT}))(?![\\w])`, 'giu')
const EXT_RE = new RegExp(`\\.(?:${DOC_EXT})$`, 'i')

function isDocHref(href: string): boolean {
  if (href.includes('${')) return false
  if (/^(https?:|mailto:)/i.test(href)) return true
  return EXT_RE.test(href.replace(/[?#].*$/, ''))
}

export function extractDocLinks(text: string, source: DocLink['source']): DocLink[] {
  const out: DocLink[] = []
  const seen = new Set<string>()
  const push = (href: string, title: string) => {
    const h = href.trim()
    if (!h || seen.has(h) || !isDocHref(h)) return
    seen.add(h)
    out.push({ href: h, title: title.trim() || h, source })
  }
  for (const match of text.matchAll(MD_LINK_RE)) push(match[2]!, match[1]!)
  for (const match of text.matchAll(URL_RE)) push(match[0], match[0])
  // 先把 URL 摘掉，避免把 https://host/a.md 里的 //host/a.md 当成本地路径。
  const withoutUrls = text.replace(/https?:\/\/[^\s<>()\[\]"'，。；！？、（）【】「」『』]+/g, ' ')
  for (const match of withoutUrls.matchAll(LOCAL_RE)) push(match[0], match[0])
  for (const match of withoutUrls.matchAll(BARE_NAME_RE)) push(match[1]!, match[1]!)
  return out
}

/** 多段文本合并去重；不截断（需要上限的调用方自己 slice）。 */
export function collectDocLinks(parts: Array<{ text?: string; source: DocLink['source'] }>): DocLink[] {
  const seen = new Set<string>()
  const out: DocLink[] = []
  for (const part of parts) {
    for (const link of extractDocLinks(part.text ?? '', part.source)) {
      if (seen.has(link.href)) continue
      seen.add(link.href)
      out.push(link)
    }
  }
  return out
}
