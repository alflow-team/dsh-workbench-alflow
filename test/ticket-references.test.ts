// #164 任务引用：词法 / 候选解析 / alflow:// 协议 / 字段取值 / 性能 / RichText 自动链接化。
import { afterEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  buildTicketIndex,
  findTicketRef,
  findTicketRefs,
  parseAlflowUri,
  resolveTicketRefCandidates,
  ticketRefDisplay,
  ticketRefHref,
  ticketRefProgress,
  ticketStatusLabel,
  ticketCurrentNodeLabel,
  ticketRoleLabel,
} from '../client/ticket-refs'
import { setTicketDirectoryForTests, resetTicketDirectoryForTests } from '../client/ticket-directory'
import { TicketRefHandlersContext, type TicketRefHandlers } from '../client/ticket-ref-context'
import { TaskRefHoverContent } from '../client/task-ref'
import { RichText } from '../client/rich-text'
import type { Project, Ticket } from '../src/domain/types'

const project = (id: string, name: string, archived = false): Project => ({
  id, name, archived, workflowId: 'wf', createdAt: 1, updatedAt: 1,
} as unknown as Project)

const ticket = (
  id: string,
  number: number,
  projectId: string,
  title: string,
  status: string,
  role?: string,
  archived = false,
): Ticket => ({
  id,
  projectId,
  number,
  title,
  status,
  ...(role ? { assigneeRole: role } : {}),
  archived,
  workflowSteps: [
    { id: 'req-review', name: 'req-review', title: '需求评审' },
    { id: 'dev-frontend', name: 'dev-frontend', title: '前端开发' },
    { id: 'done', name: 'done', title: '完成' },
  ],
  updatedAt: 1,
} as unknown as Ticket)

const projects = [project('p-a', 'AlFlow 文档'), project('p-b', 'AlFlow 工作台'), project('p-c', 'AlFlow 官网')]
const tickets = [
  ticket('t-b', 164, 'p-b', '任务引用快捷链接渲染（插件侧）', 'dev-frontend', 'developer'),
  ticket('t-a', 164, 'p-a', '会话与工作台任务引用快捷链接', 'req-review', 'product_manager'),
  ticket('t-c', 164, 'p-c', '官网文档导航里的任务引用', 'done', 'tester'),
  ticket('t-999', 999, 'p-b', '仅归档', 'done', 'tester', true),
  ticket('t-200', 200, 'p-b', '阻塞票', 'blocked', 'ops'),
]

const handlers: TicketRefHandlers = {
  openTicket: vi.fn(),
  openSession: vi.fn(),
  openInbox: vi.fn(),
  openDocument: vi.fn(),
  openProject: vi.fn(),
  notify: vi.fn(),
}

const renderRich = (text: string, withProvider = true): string => {
  const element = React.createElement(RichText, { text })
  return renderToStaticMarkup(withProvider
    ? React.createElement(TicketRefHandlersContext.Provider, { value: handlers }, element)
    : element)
}

afterEach(() => {
  resetTicketDirectoryForTests()
})

describe('ticket-refs lexical', () => {
  it('matches # + 1-4 digits with no leading zero and rejects unsafe neighbours', () => {
    expect(findTicketRefs('见#161。')).toEqual([{ number: 161, start: 1, end: 5 }])
    expect(findTicketRefs('（#161）')).toHaveLength(1)
    expect(findTicketRefs('#161,')).toHaveLength(1)
    expect(findTicketRefs('**#161**')).toHaveLength(1)
    expect(findTicketRefs('#9999')).toEqual([{ number: 9999, start: 0, end: 5 }])

    for (const text of [
      'abc#161', '#161abc', 'v1#161', '&#161;', 'docs/#161', 'a/#161',
      '#99999', '#123456', '#0001', '#0', 'https://example.com/#161', 'https://example.com/a#161', 'owner/repo#123',
    ]) {
      expect(findTicketRefs(text), text).toEqual([])
    }
    // 边界：不是只靠字符串前缀
    expect(findTicketRef('见 #161 和 #162', 5)?.number).toBe(162)
  })
})

describe('ticket-refs index & candidates', () => {
  it('keeps unarchived tickets across projects and sorts current project first then project name', () => {
    const index = buildTicketIndex(tickets, projects, 'p-b')
    expect(resolveTicketRefCandidates(index, 999)).toEqual([])
    // 其余按项目名 localeCompare（zh：官网 < 文档）
    expect(resolveTicketRefCandidates(index, 164).map((item) => item.ticket.projectId)).toEqual(['p-b', 'p-c', 'p-a'])
    expect(resolveTicketRefCandidates(index, 164, 'p-c').map((item) => item.ticket.id)).toEqual(['t-c'])
    // 带 project 参数找不到时不回退其它项目
    expect(resolveTicketRefCandidates(index, 164, 'p-x')).toEqual([])
    // 归档项目里的票也不参与
    const archivedIndex = buildTicketIndex(tickets, [project('p-a', 'A', true), project('p-b', 'B'), project('p-c', 'C')], 'p-b')
    expect(resolveTicketRefCandidates(archivedIndex, 164).map((item) => item.ticket.id)).toEqual(['t-b', 't-c'])
  })

  it('does not match archived tickets and tolerates unknown project names', () => {
    const index = buildTicketIndex(tickets, projects)
    expect(resolveTicketRefCandidates(index, 999)).toEqual([])
    const orphan = ticket('t-x', 77, 'p-unknown', '无项目', 'req-review')
    const index2 = buildTicketIndex([orphan], projects, 'p-b')
    expect(resolveTicketRefCandidates(index2, 77)[0]?.projectName).toBe('p-unknown')
  })
})

describe('alflow:// URI', () => {
  it('parses the six targets', () => {
    expect(parseAlflowUri('alflow://ticket/161')).toEqual({ kind: 'ticket', number: 161 })
    expect(parseAlflowUri('alflow://ticket/161?project=p-a&round=qa-testing:2')).toEqual({
      kind: 'ticket', number: 161, projectId: 'p-a', round: { node: 'qa-testing', round: 2 },
    })
    expect(parseAlflowUri('alflow://session/session-abc_1')).toEqual({ kind: 'session', sessionId: 'session-abc_1' })
    expect(parseAlflowUri('alflow://inbox/ev-1')).toEqual({ kind: 'inbox', eventId: 'ev-1' })
    expect(parseAlflowUri('alflow://project/p-a')).toEqual({ kind: 'project', projectId: 'p-a' })
    expect(parseAlflowUri('alflow://document?ticket=161&href=docs%2F35-PRD.md&project=p-a')).toEqual({
      kind: 'document', ticket: 161, href: 'docs/35-PRD.md', projectId: 'p-a',
    })
    // host 大小写不敏感
    expect(parseAlflowUri('ALFLOW://TICKET/7')?.kind).toBe('ticket')
  })

  it('rejects invalid / unknown hosts and dangerous params', () => {
    for (const href of [
      'https://example.com', 'alflow://', 'alflow:///ticket/161', 'alflow://unknown/1',
      'alflow://ticket/0', 'alflow://ticket/99999', 'alflow://ticket/abc', 'alflow://ticket/161?project=../x',
      'alflow://ticket/161?round=bad', 'alflow://ticket/161?round=qa:0', 'alflow://session/', 'alflow://session/a/b',
      'alflow://inbox/', 'alflow://document?ticket=161', 'alflow://document?ticket=0&href=a.md',
      'alflow://document?ticket=161&href=', 'alflow://document?ticket=161&href=a%00b',
    ]) {
      expect(parseAlflowUri(href), href).toBeUndefined()
    }
  })

  it('builds href with project and round params', () => {
    expect(ticketRefHref(161)).toBe('alflow://ticket/161')
    expect(ticketRefHref(161, { projectId: 'p-a' })).toBe('alflow://ticket/161?project=p-a')
    expect(ticketRefHref(161, { round: { node: 'qa-testing', round: 2 } })).toBe('alflow://ticket/161?round=qa-testing:2')
  })
})

describe('field extraction', () => {
  it('maps status / current node / role / project / progress with — fallbacks', () => {
    const index = buildTicketIndex(tickets, projects, 'p-b')
    const candidate = resolveTicketRefCandidates(index, 164, 'p-a')[0]!
    const display = ticketRefDisplay(candidate, { product_manager: '产品经理' })
    expect(display).toMatchObject({
      number: 164,
      title: '会话与工作台任务引用快捷链接',
      projectName: 'AlFlow 文档',
      statusLabel: '进行中',
      nodeLabel: '需求评审',
      roleLabel: '产品经理',
      isSystem: false,
    })
    expect(ticketStatusLabel('done')).toBe('已完成')
    expect(ticketStatusLabel('cancelled')).toBe('已取消')
    expect(ticketStatusLabel('blocked')).toBe('阻塞')
    expect(ticketCurrentNodeLabel(ticket('t', 1, 'p-a', 'x', 'done'))).toBe('—')
    expect(ticketRoleLabel(undefined, {})).toBe('—')
    expect(ticketRoleLabel('developer', {})).toBe('developer')
    expect(ticketRoleLabel('developer', { developer: '研发部' })).toBe('研发部')
    // 节点态进度：当前节点之前已完成的步骤数 / 总步骤
    expect(ticketRefProgress(ticket('t', 1, 'p-a', 'x', 'dev-frontend'))).toEqual({ done: 1, total: 3 })
    expect(ticketRefProgress(ticket('t', 1, 'p-a', 'x', 'done'))).toBeUndefined()
    expect(ticketRefProgress(ticket('t', 1, 'p-a', 'x', 'unknown-node'))).toBeUndefined()
    // round 定位行
    const withRound = ticketRefDisplay(candidate, { product_manager: '产品经理' }, { node: 'qa-testing', round: 2 })
    expect(withRound.roundLabel).toBe('qa-testing · 第 2 轮')
    expect(ticketRefDisplay(candidate, undefined, { node: 'req-review', round: 3 }).roundLabel).toBe('需求评审 · 第 3 轮')
  })
})

describe('performance', () => {
  it('scans and resolves ~1 MiB text with 10k references under 100 ms (median of 5 rounds after warmup)', () => {
    const unit = '见 #164。'
    const refs = unit.repeat(10_000)
    const text = refs + 'x'.repeat(1024 * 1024 - refs.length)
    const index = buildTicketIndex(tickets, projects, 'p-b')
    const runOnce = (): number => {
      const started = performance.now()
      const matches = findTicketRefs(text)
      let count = 0
      for (const match of matches) {
        if (resolveTicketRefCandidates(index, match.number).length > 0) count += 1
      }
      const elapsed = performance.now() - started
      if (matches.length !== 10_000 || count !== 10_000) {
        throw new Error(`unexpected scan result: ${matches.length}/${count}`)
      }
      return elapsed
    }
    // 预热让 JIT 稳定，再取多轮中位数（PRD §8.1：单次取多轮中位数，不放宽阈值）。
    for (let i = 0; i < 3; i += 1) runOnce()
    const rounds = Array.from({ length: 5 }, () => runOnce())
    const sorted = [...rounds].sort((a, b) => a - b)
    const median = sorted[Math.floor(sorted.length / 2)]!
    console.info(`[#164 performance] median ${median.toFixed(1)} ms (min ${sorted[0]!.toFixed(1)} / max ${sorted[sorted.length - 1]!.toFixed(1)} ms)`)
    expect(median).toBeLessThan(100)
  })
})

describe('RichText auto-linkification', () => {
  it('renders resolvable #N as an alflow:// link only when a directory + provider exist', () => {
    setTicketDirectoryForTests({ tickets, projects, currentProjectId: 'p-b', roleLabels: { developer: '研发部' } })
    const html = renderRich('见 #164。')
    expect(html).toContain('href="alflow://ticket/164"')
    expect(html).toContain('>#164</a>')
    expect(html).not.toContain('<a href="alflow://ticket/164">#164</a><a')

    // 没有 provider：保持旧行为（纯文本）
    const plain = renderRich('见 #164。', false)
    expect(plain).not.toContain('alflow://ticket/164')
    expect(plain).toContain('#164')
  })

  it('leaves unknown / archived / 5-digit / leading-zero / code / URL / link-label text alone', () => {
    setTicketDirectoryForTests({ tickets, projects, currentProjectId: 'p-b' })
    const html = renderRich('#9999 #99999 #0001 #0 abc#164 #164abc docs/#164 `#164`\n\n```\n#164\n```')
    expect(html).not.toContain('href="alflow://ticket/')
    expect(html).toContain('#9999')
    expect(html).toContain('>#164</code>')

    const url = renderRich('https://example.com/#164 和 [#164](https://example.com/164) 和 ![#164](https://example.com/a.png)')
    expect(url).not.toContain('href="alflow://ticket/164"')
    expect(url).toContain('href="https://example.com/#164"')

    // 链接标签内不再嵌套自动链接
    const label = renderRich('[见 #164](https://example.com)')
    expect(label).not.toContain('alflow://ticket/164')
  })

  it('matches CJK-adjacent and emphasis-wrapped references', () => {
    setTicketDirectoryForTests({ tickets, projects, currentProjectId: 'p-b' })
    const html = renderRich('（#164）和 **#164**')
    expect((html.match(/href="alflow:\/\/ticket\/164"/g) ?? []).length).toBe(2)
    expect(html).toContain('<strong>')
  })

  it('never nests auto links inside emphasis / strikethrough labels of an existing link (B2)', () => {
    setTicketDirectoryForTests({ tickets, projects, currentProjectId: 'p-b' })
    const cases: Array<{ text: string; href: string }> = [
      { text: '[**#164**](https://example.com)', href: 'https://example.com' },
      { text: '[~~#164~~](https://example.com)', href: 'https://example.com' },
      { text: '[*#164*](https://example.com)', href: 'https://example.com' },
      { text: '[*#164*](alflow://ticket/164)', href: 'alflow://ticket/164' },
    ]
    for (const { text, href } of cases) {
      const html = renderRich(text)
      // 只有一个 <a> / 一个 href：标签内不再生成 auto 链接。
      expect((html.match(/<a /g) ?? []).length, text).toBe(1)
      expect((html.match(/href=/g) ?? []).length, text).toBe(1)
      expect(html, text).toContain(`href="${href}"`)
    }
    const bold = renderRich('[**#164**](https://example.com)')
    expect(bold).toContain('<strong><span>#164</span></strong>')
    expect(bold).not.toContain('data-af-taskref')
  })

  it('renders markdown alflow:// links for tickets and the other targets', () => {
    setTicketDirectoryForTests({ tickets, projects, currentProjectId: 'p-b' })
    const html = renderRich('[#164](alflow://ticket/164) [会话](alflow://session/session-1) [项目](alflow://project/p-a)')
    expect(html).toContain('href="alflow://ticket/164"')
    expect(html).toContain('href="alflow://session/session-1"')
    expect(html).toContain('href="alflow://project/p-a"')
    // 未知 host / 非法地址不渲染成可点
    const bad = renderRich('[坏](alflow://evil/1) [非法](alflow://ticket/99999)')
    expect(bad).not.toContain('href="alflow://evil')
    expect(bad).not.toContain('href="alflow://ticket/99999"')
    expect(bad).toContain('坏')
  })

  it('keeps original DOM text (no hidden markers) and shows no link for unresolved markdown ticket links', () => {
    setTicketDirectoryForTests({ tickets, projects, currentProjectId: 'p-b' })
    const html = renderRich('见 #164')
    expect(html).toContain('>#164</a>')
    expect(html).not.toContain('data-alflow')
    const unresolved = renderRich('[#9999](alflow://ticket/9999)')
    expect(unresolved).not.toContain('href="alflow://ticket/9999"')
    expect(unresolved).toContain('#9999')
  })
})

describe('hover preview content', () => {
  it('renders the four fields, project name, native status label and progress-free meta', () => {
    const index = buildTicketIndex(tickets, projects, 'p-b')
    const candidates = resolveTicketRefCandidates(index, 164)
    const html = renderToStaticMarkup(React.createElement(TaskRefHoverContent, {
      number: 164,
      candidates,
      currentProjectId: 'p-b',
      roleLabels: { product_manager: '产品经理', developer: '研发部' },
    }))
    expect(html).toContain('3 个同号任务')
    expect(html).toContain('当前项目')
    expect(html).toContain('点击选择要打开的任务')
    expect(html).toContain('AlFlow 文档')

    const unique = renderToStaticMarkup(React.createElement(TaskRefHoverContent, {
      number: 164,
      candidates: [candidates.find((item) => item.ticket.projectId === 'p-a')!],
      currentProjectId: 'p-b',
      roleLabels: { product_manager: '产品经理' },
    }))
    expect(unique).toContain('会话与工作台任务引用快捷链接')
    expect(unique).toContain('当前节点')
    expect(unique).toContain('负责角色')
    expect(unique).toContain('产品经理')
    expect(unique).toContain('进行中')
    expect(unique).toContain('AlFlow 文档')
  })
})
