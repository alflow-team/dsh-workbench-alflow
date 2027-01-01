// 轻量 Markdown 富文本渲染（不注入 HTML，全部走 React 元素，天然防 XSS）：
// 段落 / 标题 / 加粗斜体删除线 / 行内代码 / 代码块 / 有序无序列表 / 引用 / 表格 / 链接 / 图片。
// 图片支持 http(s) 与本地路径（本地路径经 util.image 转 data URL）。
import React, { useContext, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { command } from './api'
import { openHref } from './open'
import { TicketRefHandlersContext } from './ticket-ref-context'
import { AlflowProtocolLink, TicketRefLink, useTicketDirectory } from './task-ref'
import { parseAlflowUri, TICKET_REF_SOURCE } from './ticket-refs'

const IMG_EXT = 'png|jpe?g|gif|webp|bmp|svg'
const FILE_EXT = `${IMG_EXT}|pdf|docx?|xlsx?|pptx?|txt|md|markdown|json|ya?ml|csv|log|zip|tar|gz|tgz|7z|rar|apk|ipa|exe|dmg|pkg|mp4|mov|avi|mkv|mp3|wav|ogg|m4a|html?|htm`
const IMG_RE = new RegExp(`\\.(?:${IMG_EXT})$`, 'i')
const imageCache = new Map<string, string>()

const linkStyle: React.CSSProperties = { color: 'var(--af-accent)', textDecoration: 'underline', textUnderlineOffset: 2 }
const codeStyle: React.CSSProperties = {
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  fontSize: '0.92em',
  background: 'var(--af-hover)',
  border: '1px solid var(--af-border-soft)',
  borderRadius: 4,
  padding: '0 4px',
}

function safeHref(href: string): string | undefined {
  const t = href.trim()
  if (!t) return undefined
  // alflow:// 只由上面的协议分支渲染，普通 markdown 链接不接受它。
  if (/^alflow:/i.test(t)) return undefined
  if (/^(https?:|mailto:|file:)/i.test(t)) return t
  if (t.startsWith('/') || t.startsWith('./') || t.startsWith('../')) return t
  if (t.startsWith('~/')) return t
  // 裸相对路径（docs/product/PRD-xxx.md）：交给 host 按任务 worktree / 仓库解析。
  if (/^[\w.\-\p{L}\p{N}]+(?:\/[\w.\-\p{L}\p{N}]+)+$/u.test(t)) return t
  // 裸文件名（README.md / PRD-xxx.md）：同样交给 host 解析。
  if (/^[\w.\-\p{L}\p{N}]+\.[A-Za-z0-9]+$/u.test(t)) return t
  return undefined
}

function RichImage({ src, alt, ticketId }: { src: string; alt: string; ticketId?: string }) {
  const path = src.replace(/^file:\/\//, '')
  const remote = /^https?:/i.test(path)
  const cacheKey = `${ticketId ?? ''}|${path}`
  const [url, setUrl] = useState<string | undefined>(remote ? path : imageCache.get(cacheKey))
  const [failed, setFailed] = useState(false)
  const [zoomed, setZoomed] = useState(false)

  useEffect(() => {
    if (remote || url || failed) return
    let alive = true
    void command<{ dataUrl: string }>({ op: 'util.image', input: { path, ...(ticketId ? { ticketId } : {}) } })
      .then((r) => {
        if (!alive) return
        if (r.ok && r.result?.dataUrl) {
          imageCache.set(cacheKey, r.result.dataUrl)
          setUrl(r.result.dataUrl)
        } else {
          setFailed(true)
        }
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [path, ticketId, remote, url, failed, cacheKey])

  useEffect(() => {
    if (!zoomed) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setZoomed(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [zoomed])

  const fallback = (
    <a
      href={safeHref(path)}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        void openHref(path, ticketId)
      }}
      style={{ ...linkStyle, fontSize: 12 }}
    >
      图片：{alt || path}
    </a>
  )
  if (failed) return fallback
  if (!url) return <span style={{ fontSize: 12, opacity: 0.55 }}>图片加载中…</span>
  return (
    <>
      <img
        src={url}
        alt={alt}
        loading="lazy"
        title="点击放大"
        onError={() => setFailed(true)}
        onClick={(event) => {
          event.stopPropagation()
          setZoomed(true)
        }}
        style={{
          display: 'block',
          maxWidth: '100%',
          maxHeight: 480,
          borderRadius: 8,
          border: '1px solid var(--af-border-soft)',
          margin: '6px 0',
          cursor: 'zoom-in',
        }}
      />
      {zoomed &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            onClick={() => setZoomed(false)}
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 9999,
              background: 'rgba(0,0,0,.82)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 24,
              cursor: 'zoom-out',
            }}
          >
            <img
              src={url}
              alt={alt}
              onClick={(event) => event.stopPropagation()}
              style={{ maxWidth: '92vw', maxHeight: '92vh', objectFit: 'contain', borderRadius: 8, boxShadow: '0 20px 60px rgba(0,0,0,.5)', cursor: 'default' }}
            />
            <div
              onClick={(event) => event.stopPropagation()}
              style={{ position: 'absolute', top: 16, right: 16, display: 'flex', gap: 8 }}
            >
              <button
                type="button"
                onClick={() => setZoomed(false)}
                style={{ padding: '5px 10px', borderRadius: 6, border: '1px solid rgba(255,255,255,.28)', background: 'rgba(0,0,0,.55)', color: '#fff', cursor: 'pointer' }}
              >
                关闭
              </button>
              <button
                type="button"
                onClick={() => void openHref(path, ticketId)}
                style={{ padding: '5px 10px', borderRadius: 6, border: '1px solid rgba(255,255,255,.28)', background: 'rgba(0,0,0,.55)', color: '#fff', cursor: 'pointer' }}
              >
                用默认应用打开
              </button>
            </div>
          </div>,
          document.body,
        )}
    </>
  )
}

const INLINE_RE = new RegExp(
  [
    '!\\[([^\\]]*)\\]\\(([^)\\s]+)(?:\\s+"[^"]*")?\\)',
    '\\[([^\\]]+)\\]\\(([^)\\s]+)(?:\\s+"[^"]*")?\\)',
    '`([^`\\n]+)`',
    '\\*\\*([^*\\n]+)\\*\\*',
    '__([^_\\n]+)__',
    '~~([^~\\n]+)~~',
    '\\*([^*\\n]+)\\*',
    '(https?://[^\\s<>()\\[\\]]+)',
    `((?:file:\\/\\/)?(?:\\/|\\.\\.?\\/|~\\/|(?:[\\w.\\-\\p{L}\\p{N}]+\\/)+)[^\\s()<>\\[\\]"'，。；！？、（）【】「」『』\\\\]+?\\.(?:${IMG_EXT}))`,
    `((?:file:\\/\\/)?(?:\\/|\\.\\.?\\/|~\\/|(?:[\\w.\\-\\p{L}\\p{N}]+\\/)+)[^\\s()<>\\[\\]"'，。；！？、（）【】「」『』\\\\]+?\\.(?:${FILE_EXT}))`,
    `([\\w.\\-\\p{L}\\p{N}]+\\.(?:${FILE_EXT})(?![\\w]))`,
    '(\\n)',
    TICKET_REF_SOURCE,
  ].join('|'),
  'gu',
)

interface InlineRefs {
  handlers: NonNullable<React.ContextType<typeof TicketRefHandlersContext>>
  directory: ReturnType<typeof useTicketDirectory>
}

function renderInline(
  text: string,
  ticketId?: string,
  keyPrefix = 'i',
  refs?: InlineRefs,
  inLink = false,
): React.ReactNode[] {
  const out: React.ReactNode[] = []
  let last = 0
  let key = 0
  // 每次调用独立实例：递归渲染（链接文字 / 加粗内部）会重置共享正则的 lastIndex，导致外层死循环。
  const re = new RegExp(INLINE_RE.source, 'gu')
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (!m[0]) {
      re.lastIndex++
      continue
    }
    if (m.index > last) out.push(text.slice(last, m.index))
    const [full, imgAlt, imgSrc, linkText, linkHref, code, bold, bold2, strike, italic, url, bareImg, bareFile, bareName, newline, ticketRefNumber] = m
    const k = `${keyPrefix}-${key++}`
    if (imgSrc !== undefined) out.push(<RichImage key={k} src={imgSrc} alt={imgAlt ?? ''} ticketId={ticketId} />)
    else if (linkHref !== undefined) {
      const isAlflow = /^alflow:/i.test(linkHref)
      const alflowTarget = isAlflow && refs ? parseAlflowUri(linkHref) : undefined
      if (isAlflow) {
        if (alflowTarget?.kind === 'ticket') {
          out.push(
            <TicketRefLink
              key={k}
              number={alflowTarget.number}
              label={renderInline(linkText ?? '', ticketId, `${k}-t`, refs, true)}
              projectId={alflowTarget.projectId}
              round={alflowTarget.round}
              href={linkHref}
            />,
          )
        } else if (alflowTarget) {
          out.push(
            <AlflowProtocolLink
              key={k}
              href={linkHref}
              label={renderInline(linkText ?? '', ticketId, `${k}-t`, refs, true)}
            />,
          )
        } else {
          // 未知 host / 非法参数 / 没有索引：保持纯文本，不做可点入口。
          out.push(<span key={k}>{linkText}</span>)
        }
      } else {
        const href = safeHref(linkHref)
        out.push(
          href ? (
            <a
              key={k}
              href={href}
              onClick={(event) => {
                event.preventDefault()
                event.stopPropagation()
                void openHref(href, ticketId)
              }}
              style={linkStyle}
              title={href}
            >
              {renderInline(linkText ?? '', ticketId, `${k}-t`, refs, true)}
            </a>
          ) : (
            <span key={k}>{linkText}</span>
          ),
        )
      }
    } else if (code !== undefined) out.push(<code key={k} style={codeStyle}>{code}</code>)
    // #164 复审 B2：链接标签里的强调 / 删除线递归必须继续带着 inLink，避免嵌套 <a>。
    else if (bold !== undefined || bold2 !== undefined) out.push(<strong key={k}>{renderInline(bold ?? bold2 ?? '', ticketId, `${k}-b`, refs, inLink)}</strong>)
    else if (strike !== undefined) out.push(<del key={k}>{renderInline(strike, ticketId, `${k}-s`, refs, inLink)}</del>)
    else if (italic !== undefined) out.push(<em key={k}>{renderInline(italic, ticketId, `${k}-e`, refs, inLink)}</em>)
    else if (url !== undefined)
      out.push(
        <a
          key={k}
          href={url}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            void openHref(url, ticketId)
          }}
          style={linkStyle}
        >
          {url}
        </a>,
      )
    else if (bareImg !== undefined) out.push(<RichImage key={k} src={bareImg} alt="" ticketId={ticketId} />)
    else if (bareFile !== undefined)
      out.push(
        <a
          key={k}
          href={safeHref(bareFile)}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            void openHref(bareFile, ticketId)
          }}
          style={linkStyle}
          title={bareFile}
        >
          {bareFile}
        </a>,
      )
    else if (bareName !== undefined)
      out.push(
        <a
          key={k}
          href={safeHref(bareName)}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            void openHref(bareName, ticketId)
          }}
          style={linkStyle}
          title={bareName}
        >
          {bareName}
        </a>,
      )
    else if (newline !== undefined) out.push(<br key={k} />)
    else if (ticketRefNumber !== undefined) {
      if (refs && !inLink) out.push(<TicketRefLink key={k} number={Number(ticketRefNumber)} auto />)
      else out.push(<span key={k}>{full}</span>)
    }
    last = m.index + full.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

type Block =
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'hr' }
  | { kind: 'table'; header: string[]; rows: string[][] }
  | { kind: 'image'; src: string; alt: string }
  | { kind: 'list'; items: ListItem[] }

interface ListItem {
  indent: number
  ordered: boolean
  text: string
  children: ListItem[]
}

const LIST_RE = /^(\s*)([-*+]|\d+\.)\s+(.*)$/
const FENCE_RE = /^```(\w*)\s*$/
const HEADING_RE = /^(#{1,6})\s+(.*)$/
const HR_RE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/
const QUOTE_RE = /^\s*>\s?/

const isBlockStart = (line: string): boolean =>
  FENCE_RE.test(line) || HEADING_RE.test(line) || HR_RE.test(line) || QUOTE_RE.test(line) || !!LIST_RE.exec(line) || /^!\[[^\]]*\]\([^)\s]+\)$/.test(line.trim())

function parseList(lines: string[]): ListItem[] {
  const roots: ListItem[] = []
  const stack: Array<{ item: ListItem; indent: number }> = []
  for (const raw of lines) {
    const m = LIST_RE.exec(raw)
    if (!m) continue
    const indent = m[1]!.replace(/\t/g, '  ').length
    const item: ListItem = { indent, ordered: /\d/.test(m[2]!), text: m[3]!, children: [] }
    while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop()
    const parent = stack[stack.length - 1]
    if (parent) parent.item.children.push(item)
    else roots.push(item)
    stack.push({ item, indent })
  }
  return roots
}

function parseBlocks(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim()) {
      i++
      continue
    }
    const fence = FENCE_RE.exec(line)
    if (fence) {
      const code: string[] = []
      i++
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) {
        code.push(lines[i]!)
        i++
      }
      i++
      blocks.push({ kind: 'code', lang: fence[1] ?? '', code: code.join('\n') })
      continue
    }
    if (QUOTE_RE.test(line)) {
      const quote: string[] = []
      while (i < lines.length && QUOTE_RE.test(lines[i]!)) {
        quote.push(lines[i]!.replace(/^\s*>\s?/, ''))
        i++
      }
      blocks.push({ kind: 'quote', lines: quote })
      continue
    }
    const heading = HEADING_RE.exec(line)
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]! })
      i++
      continue
    }
    if (HR_RE.test(line)) {
      blocks.push({ kind: 'hr' })
      i++
      continue
    }
    // 表格：当前行有 |，下一行是 |---|---| 分隔
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1]!) && lines[i + 1]!.includes('|')) {
      const split = (l: string) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
      const header = split(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) {
        rows.push(split(lines[i]!))
        i++
      }
      blocks.push({ kind: 'table', header, rows })
      continue
    }
    if (LIST_RE.test(line)) {
      const listLines: string[] = []
      while (i < lines.length && lines[i]!.trim() && (LIST_RE.test(lines[i]!) || /^\s{2,}\S/.test(lines[i]!))) {
        listLines.push(lines[i]!)
        i++
      }
      blocks.push({ kind: 'list', items: parseList(listLines) })
      continue
    }
    const aloneImage = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(line.trim())
    if (aloneImage) {
      blocks.push({ kind: 'image', src: aloneImage[2]!, alt: aloneImage[1] ?? '' })
      i++
      continue
    }
    const trimmed = line.trim()
    if (IMG_RE.test(trimmed) && !/\s/.test(trimmed)) {
      blocks.push({ kind: 'image', src: trimmed, alt: '' })
      i++
      continue
    }
    const paragraph = [line]
    i++
    while (i < lines.length && lines[i]!.trim() && !isBlockStart(lines[i]!)) {
      paragraph.push(lines[i]!)
      i++
    }
    blocks.push({ kind: 'paragraph', lines: paragraph })
  }
  return blocks
}

function renderList(items: ListItem[], ticketId?: string, refs?: InlineRefs): React.ReactNode {
  return (
    <>
      {items.map((item, idx) => {
        const Tag = item.ordered ? 'ol' : 'ul'
        return (
          <li key={idx} style={{ margin: '2px 0' }}>
            {renderInline(item.text, ticketId, `li-${idx}`, refs)}
            {item.children.length > 0 && (
              <Tag style={{ margin: '2px 0 2px 0', paddingLeft: 18 }}>{renderList(item.children, ticketId, refs)}</Tag>
            )}
          </li>
        )
      })}
    </>
  )
}

export function RichText({ text, ticketId, style }: { text?: string; ticketId?: string; style?: React.CSSProperties }) {
  const blocks = parseBlocks(text ?? '')
  // #164：只有外层提供 TicketRefHandlersContext 时才做自动链接化；没有索引的旧用法保持纯文本。
  const handlers = useContext(TicketRefHandlersContext)
  const directory = useTicketDirectory()
  const refs: InlineRefs | undefined = handlers ? { handlers, directory } : undefined
  return (
    <div className="af-rich" style={{ fontSize: 13, lineHeight: 1.65, overflowWrap: 'anywhere', ...style }}>
      {blocks.map((b, idx) => {
        switch (b.kind) {
          case 'paragraph':
            return (
              <p key={idx} style={{ margin: '0 0 8px' }}>
                {renderInline(b.lines.join('\n'), ticketId, `p${idx}`, refs)}
              </p>
            )
          case 'heading': {
            const size = [16, 15, 14, 13.5, 13, 13][Math.min(b.level - 1, 5)]
            return (
              <div key={idx} style={{ fontSize: size, fontWeight: 700, margin: idx ? '10px 0 4px' : '0 0 4px', lineHeight: 1.4 }}>
                {renderInline(b.text, ticketId, `h${idx}`, refs)}
              </div>
            )
          }
          case 'code':
            return (
              <pre key={idx} style={{ margin: '6px 0 10px', padding: '8px 10px', background: 'var(--af-hover)', border: '1px solid var(--af-border-soft)', borderRadius: 8, overflow: 'auto', fontSize: 12, lineHeight: 1.55 }}>
                <code style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>{b.code}</code>
              </pre>
            )
          case 'quote':
            return (
              <blockquote key={idx} style={{ margin: '6px 0', padding: '2px 0 2px 10px', borderLeft: '3px solid var(--af-accent)', opacity: 0.85 }}>
                {b.lines.map((line, li) => (
                  <div key={li}>{renderInline(line, ticketId, `q${idx}-${li}`, refs)}</div>
                ))}
              </blockquote>
            )
          case 'hr':
            return <hr key={idx} style={{ border: 0, borderTop: '1px solid var(--af-border-soft)', margin: '8px 0' }} />
          case 'image':
            return <RichImage key={idx} src={b.src} alt={b.alt} ticketId={ticketId} />
          case 'list': {
            const ordered = b.items[0]?.ordered ?? false
            const Tag = ordered ? 'ol' : 'ul'
            return (
              <Tag key={idx} style={{ margin: '4px 0 8px', paddingLeft: 20 }}>
                {renderList(b.items, ticketId, refs)}
              </Tag>
            )
          }
          case 'table':
            return (
              <div key={idx} style={{ overflowX: 'auto', margin: '6px 0 10px' }}>
                <table style={{ borderCollapse: 'collapse', fontSize: 12.5, minWidth: '50%' }}>
                  <thead>
                    <tr>
                      {b.header.map((c, ci) => (
                        <th key={ci} style={{ textAlign: 'left', padding: '4px 8px', border: '1px solid var(--af-border-soft)', background: 'var(--af-hover)', fontWeight: 600 }}>
                          {renderInline(c, ticketId, `th${idx}-${ci}`, refs)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((row, ri) => (
                      <tr key={ri}>
                        {row.map((c, ci) => (
                          <td key={ci} style={{ padding: '4px 8px', border: '1px solid var(--af-border-soft)', verticalAlign: 'top' }}>
                            {renderInline(c, ticketId, `td${idx}-${ri}-${ci}`, refs)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          default:
            return null
        }
      })}
    </div>
  )
}
