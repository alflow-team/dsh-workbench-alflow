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

// ── #73 产出 / 引用路径的清洗与可打开性 ─────────────────────────────────────────
// recordResult 落盘 outputs 与列表提取三层清单共用这一份：Agent 常把说明写进路径
//（`.oss-export-report.json（不入 git）`、`alflow/t-27：docs/x.md`），服务器 / 构建产物与 URL 片段也被当成文档列出。

/** 含 `*` / `?` / `{a,b}` 通配即不是单个文件，不作为文档项。 */
export function hasDocWildcard(href: string): boolean {
  return /[*?]/.test(href) || /\{[^}]*\}/.test(href)
}

/**
 * `.git` 元数据（`config` / `HEAD` / `objects/**`）：不是文档，也不能作为引用被打开。
 * 任何一段是 `.git` 都算（含大小写 / 反斜杠），`.gitignore` 这类以 `.git` 开头的正常文件名不受影响。
 */
export function isGitInternalHref(href: string): boolean {
  return href.split(/[\\/]+/).some((segment) => segment.toLowerCase() === '.git')
}

const WRAP_QUOTES_RE = /^[\"'`“”‘’「」『』]+|[\"'`“”‘’「」『』]+$/g

/** 去掉路径尾部最后一组 `（…）` / `(…)`（支持嵌套）；不以括号结尾原样返回。 */
function stripTrailingParenNote(text: string): string {
  let out = text.trimEnd()
  for (;;) {
    const closing = out.at(-1)
    if (closing !== '）' && closing !== ')') return out
    const opening = closing === '）' ? '（' : '('
    let depth = 0
    let start = -1
    for (let index = out.length - 1; index >= 0; index -= 1) {
      const char = out[index]!
      if (char === closing) depth += 1
      else if (char === opening) {
        depth -= 1
        if (depth === 0) {
          start = index
          break
        }
      }
    }
    if (start < 0) return out
    out = out.slice(0, start).trimEnd()
  }
}

/**
 * 清洗写进路径里的说明文字（#73 C）：
 * - 去首尾引号 / 书名号与 `file://` 前缀；
 * - 去尾部 `（…）` / `(…)` 说明组（`.oss-export/（…）` 清洗后仍是目录项）；
 * - 去前导标签 `〈分支〉：` / `xxx：`——只认全角冒号，或前缀含 `/` 的半角冒号（排除 Windows 盘符 `C:` 与 URL scheme），
 *   且余下部分不含空白（`提交：… ed4892e（…）；主仓库 …` 这类整句不是路径，留给调用方按不可打开丢弃）。
 * 纯函数、幂等；清洗后仍不可打开的由 docHrefDropReason 判定。
 */
export function cleanDocPath(raw: string): string {
  let text = raw.trim().replace(WRAP_QUOTES_RE, '')
  text = text.replace(/^file:\/\//i, '')
  text = stripTrailingParenNote(text)
  const labeled = /^([^\s：:]+)([：:])(\S.*)$/.exec(text)
  if (labeled) {
    const [, label, separator, rest] = labeled
    const windowsDrive = separator === ':' && /^[A-Za-z]$/.test(label!)
    const pathRemainder = !!rest && !/\s/.test(rest)
    // 复审问题 3：余下部分必须仍是路径（含 `/`）才剥标签前缀，否则 `notes/2026：总结.md`、`notes/a.md:12`
    // 这类文件名内含全角 / 半角冒号的真实路径会被误剥成 `总结.md` / `12`，可能静默打开同名错文件。
    if (!windowsDrive && pathRemainder && rest!.includes('/') && (separator === '：' || label!.includes('/'))) text = rest!
  }
  return text.trim()
}

/**
 * `cleanDocPath` 不再剥「标签：裸文件名」的前缀（余下部分不含 `/`，可能是真实文件名的一部分）。
 * 解析完整 href 未命中时，把这类标签前缀再剥一次作为兜底：`依赖/合规：package.json` → `package.json`。
 * 只对相对路径生效（绝对路径 / `~/` / 盘符 / URL 不当标签）。
 */
export function docLabelFallback(raw: string): string | undefined {
  const text = raw.trim().replace(WRAP_QUOTES_RE, '').replace(/^file:\/\//i, '')
  const labeled = /^([^\s：:]+)([：:])(\S.*)$/.exec(text)
  if (!labeled) return undefined
  const [, label, separator, rest] = labeled
  if (!rest || /\s/.test(rest)) return undefined
  if (/^(?:[A-Za-z]:|[\\/]|~)/.test(label!)) return undefined
  const windowsDrive = separator === ':' && /^[A-Za-z]$/.test(label!)
  if (windowsDrive) return undefined
  if (separator === ':' && !label!.includes('/')) return undefined
  // #96 B1：label 是文件引用（不论冒号全 / 半角）或 rest 是行号 / 行号区间（12、12-20、12–20、12~20、12-）都不兜底。
  if (EXT_RE.test(label!)) return undefined
  if (/^\d+(?:[-–~]\d*)?$/.test(rest)) return undefined
  // 安全审查 S-5（= code-review N2）：行号引用 `docs/a.md:12` 不是「标签：裸文件名」——半角冒号且 label
  // 以文档扩展名结尾、或 rest 是纯数字时不兜底；完整路径未命中就如实显示未定位，不静默改写成裸名 `12`。
  return rest.includes('/') ? undefined : rest
}

/** 清洗一组引用的 href；标题等于原始 href（collectDocLinks 的缺省标题）时一并替换，Markdown 链接文字保留。 */
export function cleanDocLinks<T extends { href: string; title?: string }>(links: T[]): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const link of links) {
    const href = cleanDocPath(link.href)
    if (!href || seen.has(href)) continue
    seen.add(href)
    const next = { ...link, href }
    if (link.title !== undefined && link.title.trim() === link.href) next.title = href
    out.push(next)
  }
  return out
}

export type DocHrefDropReason = 'wildcard' | 'system-path' | 'git-internal' | 'prose' | 'absolute-missing' | 'artifact'

const SYSTEM_PATH_RE = /^\/(tmp|srv|var)\//

/** 以 `/` 开头但不是 `~/` 的裸路径（`/robots.txt`、`/m/brand/favicon.svg` 这类 URL 片段）。 */
export function isBareAbsoluteHref(href: string): boolean {
  return href.startsWith('/') && !href.startsWith('~/')
}

function basenamePosix(href: string): string {
  const clean = href.replace(/[?#].*$/, '').replace(/\/+$/, '')
  return clean.slice(clean.lastIndexOf('/') + 1)
}

/**
 * 本来就不可打开的引用（#73 D）：通配符、`/tmp` `/srv` `/var` 系统路径、说明文字（含空白且没有文档扩展名）
 * 一律丢弃；服务器 / 构建产物（`update.json`、`current.json`、`*.tgz`、根 `index.html`、`out/`）与本机不存在的裸绝对路径
 * 只在 `exists` 判定本机确实有这个文件时保留。`exists` 由调用方按任务 worktree（主仓 + 关联仓）/ 绝对路径实现。
 */
export async function docHrefDropReason(href: string, exists: (href: string) => Promise<boolean>): Promise<DocHrefDropReason | undefined> {
  if (hasDocWildcard(href)) return 'wildcard'
  if (SYSTEM_PATH_RE.test(href)) return 'system-path'
  // 复审问题 2：`.git` 元数据不是文档（E 的检出回退不能成为读取 config / HEAD / objects 的入口）。
  if (isGitInternalHref(href)) return 'git-internal'
  if (/\s/.test(href) && !EXT_RE.test(href.replace(/[?#].*$/, ''))) return 'prose'
  if (isBareAbsoluteHref(href)) return (await exists(href)) ? undefined : 'absolute-missing'
  const base = basenamePosix(href)
  const artifact = base === 'update.json' || base === 'current.json' || /\.tgz$/i.test(base) || href === 'index.html' || /^out\//.test(href)
  if (artifact && !(await exists(href))) return 'artifact'
  return undefined
}
