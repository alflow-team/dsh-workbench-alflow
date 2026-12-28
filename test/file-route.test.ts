// client/file-route.ts（保留能力）：扩展名路由 / DSH 大小上限 / session 作用域地址 / 预览路径。
// 纯函数，两个变体都跑（原用例在闭源测试文件里，开源版曾经零覆盖）。
import { describe, expect, it } from 'vitest'
import {
  CODE_EXT,
  DSH_EXCEL_MAX_BYTES,
  DSH_PREVIEW_MAX_BYTES,
  INVALID_HREF_FAILURE,
  NO_SESSION_NOTICE,
  basenameOf,
  docExtOf,
  docKindFromHref,
  previewPathFor,
  routeForDoc,
  sessionFileAddress,
} from '../client/file-route'

describe('docExtOf / basenameOf', () => {
  it('去掉 ?query / #fragment 后取小写扩展名；URL 只看路径部分', () => {
    expect(docExtOf('docs/09/PRD.MD?v=2#top')).toBe('md')
    expect(docExtOf('https://example.test/a/b.TSX?x=1')).toBe('tsx')
    expect(docExtOf('docs/notes')).toBe('')
    expect(docExtOf('docs/v1.2/notes')).toBe('')
    expect(docExtOf('  a/b.tar.gz  ')).toBe('gz')
  })

  it('basenameOf 取路径最后一段（忽略 query / fragment）', () => {
    expect(basenameOf('docs/09/PRD.md?v=2')).toBe('PRD.md')
    expect(basenameOf('PRD.md')).toBe('PRD.md')
    expect(basenameOf('docs/09/PRD.md#top')).toBe('PRD.md')
  })
})

describe('docKindFromHref', () => {
  it('按扩展名推断类型；未知 / 无扩展名 → other', () => {
    expect(docKindFromHref('a/b.png')).toBe('image')
    expect(docKindFromHref('a/b.PDF')).toBe('pdf')
    expect(docKindFromHref('a/b.html')).toBe('html')
    expect(docKindFromHref('a/b.md')).toBe('markdown')
    expect(docKindFromHref('a/b.txt')).toBe('text')
    expect(docKindFromHref('a/b.csv')).toBe('text')
    expect(docKindFromHref('a/b.docx')).toBe('office')
    expect(docKindFromHref('a/b.zip')).toBe('archive')
    expect(docKindFromHref('a/b.wasm')).toBe('binary')
    expect(docKindFromHref('a/b.ts')).toBe('code')
    expect(docKindFromHref('a/b.unknown')).toBe('other')
    expect(docKindFromHref('a/b')).toBe('other')
  })
})

describe('routeForDoc', () => {
  const base = { localPath: '/w/docs/09/PRD.md', hasPreview: true, sessionId: 's-1' }

  it('archive / binary / other → 外部（无条件，即使有会话与预览能力）', () => {
    for (const kind of ['archive', 'binary', 'other'] as const) {
      expect(routeForDoc({ ...base, kind, localPath: '/w/x.bin' })).toEqual({ route: 'external' })
    }
  })

  it('预览集合内的扩展名 → 预览；kind 优先于扩展名推断', () => {
    expect(routeForDoc({ ...base, kind: 'markdown' })).toEqual({ route: 'preview' })
    expect(routeForDoc({ ...base, kind: 'binary' })).toEqual({ route: 'external' })
    expect(routeForDoc({ ...base, kind: undefined })).toEqual({ route: 'preview' })
    expect(routeForDoc({ ...base, kind: undefined, localPath: '/w/a.png' })).toEqual({ route: 'preview' })
    expect(routeForDoc({ ...base, kind: undefined, localPath: '/w/a.zip' })).toEqual({ route: 'external' })
  })

  it('整文件类超过 DSH 上限 → 外部（csv/tsv 16 MiB，其余 32 MiB）；分页读取的文本不受限', () => {
    expect(routeForDoc({ ...base, kind: 'text', localPath: '/w/a.csv', bytes: DSH_EXCEL_MAX_BYTES + 1 })).toEqual({ route: 'external' })
    expect(routeForDoc({ ...base, kind: 'text', localPath: '/w/a.csv', bytes: DSH_EXCEL_MAX_BYTES })).toEqual({ route: 'preview' })
    expect(routeForDoc({ ...base, kind: 'pdf', localPath: '/w/a.pdf', bytes: DSH_PREVIEW_MAX_BYTES + 1 })).toEqual({ route: 'external' })
    expect(routeForDoc({ ...base, kind: 'pdf', localPath: '/w/a.pdf', bytes: DSH_PREVIEW_MAX_BYTES })).toEqual({ route: 'preview' })
    expect(routeForDoc({ ...base, kind: 'markdown', bytes: DSH_PREVIEW_MAX_BYTES * 4 })).toEqual({ route: 'preview' })
  })

  it('text / markdown / code 且不在不可预览表 → 纯文本兜底预览；其它 → 外部', () => {
    expect(routeForDoc({ ...base, kind: 'code', localPath: '/w/a.ts' })).toEqual({ route: 'preview' })
    expect(routeForDoc({ ...base, kind: 'text', localPath: '/w/a.log' })).toEqual({ route: 'preview' })
    expect(routeForDoc({ ...base, kind: 'text', localPath: '/w/a.mp4' })).toEqual({ route: 'external' })
    expect(routeForDoc({ ...base, kind: 'office', localPath: '/w/a.odt' })).toEqual({ route: 'external' })
  })

  it('没有 sessionId → 外部 + 信息级提示；没有预览能力 → 外部（不附提示）', () => {
    expect(routeForDoc({ ...base, sessionId: undefined })).toEqual({ route: 'external', notice: NO_SESSION_NOTICE })
    expect(routeForDoc({ ...base, hasPreview: false })).toEqual({ route: 'external' })
  })
})

describe('sessionFileAddress / previewPathFor', () => {
  it('逐段编码、保留冒号、反斜杠转 /、绝对路径保留前导 /', () => {
    expect(sessionFileAddress('s-1', 'docs/09/PRD 宠物.md')).toBe('dsh-resource://file/session/s-1/docs/09/PRD%20%E5%AE%A0%E7%89%A9.md')
    expect(sessionFileAddress('s-1', '/etc/hosts')).toBe('dsh-resource://file/session/s-1//etc/hosts')
    expect(sessionFileAddress('s 1', 'C:\\repo\\a b.ts')).toBe('dsh-resource://file/session/s%201/C:/repo/a%20b.ts')
    expect(sessionFileAddress('s-1', './docs/a.md')).toBe('dsh-resource://file/session/s-1/docs/a.md')
  })

  it('工作区内用相对路径，工作区外用绝对路径', () => {
    expect(previewPathFor('/w/docs/a.md', '/w')).toBe('docs/a.md')
    expect(previewPathFor('/w/docs/a.md', '/w/')).toBe('docs/a.md')
    expect(previewPathFor('/other/docs/a.md', '/w')).toBe('/other/docs/a.md')
    expect(previewPathFor('/w/docs/a.md', undefined)).toBe('/w/docs/a.md')
    expect(previewPathFor('C:\\repo\\docs\\a.md', 'C:\\repo')).toBe('docs/a.md')
  })
})

describe('常量与共享结构', () => {
  it('大小上限、提示文案与 code 扩展名清单是稳定契约', () => {
    expect(DSH_PREVIEW_MAX_BYTES).toBe(32 * 1024 * 1024)
    expect(DSH_EXCEL_MAX_BYTES).toBe(16 * 1024 * 1024)
    expect(INVALID_HREF_FAILURE).toEqual({ code: 'invalid_href', text: '无效路径', retryable: false })
    expect(NO_SESSION_NOTICE).toBe('当前无可用会话，已用默认应用打开')
    expect(CODE_EXT.has('ts')).toBe(true)
    expect(CODE_EXT.has('md')).toBe(false)
  })
})
