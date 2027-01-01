// #164 DSH 聊天区任务引用：用户文本 matcher / renderer、alflow-ticket 卡片围栏的纯逻辑与输出。
import { afterEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  TicketFenceLayer,
  dshTicketRefHandlers,
  setChatArchivedSessionIds,
  setChatSessionOpener,
  ticketRefUserTextRule,
  TicketUserTextNode,
} from '../client/dsh-chat-refs'
import { resetTicketDirectoryForTests, setChatWorkspaceId, setTicketDirectoryForTests } from '../client/ticket-directory'
import { setNavigationRuntime, type NavigationRuntime } from '../client/navigation'
import {
  isArchivedSessionReference,
  openSessionReference,
  resolveInboxReference,
  resolveProjectReference,
} from '../client/ticket-actions'
import type { Project, Ticket } from '../src/domain/types'

const project = (id: string, name: string, archived = false): Project => ({ id, name, archived, workspaceId: 'ws-chat' } as unknown as Project)
const ticket = (id: string, number: number, projectId: string, title: string, status: string, role?: string): Ticket => ({
  id,
  projectId,
  number,
  title,
  status,
  ...(role ? { assigneeRole: role } : {}),
  workflowSteps: [
    { id: 'req-review', name: 'req-review', title: '需求评审' },
    { id: 'dev-frontend', name: 'dev-frontend', title: '前端开发' },
  ],
} as unknown as Ticket)

const projects = [project('p-a', 'AlFlow 文档'), project('p-b', 'AlFlow 工作台')]
const tickets = [
  ticket('t-a1', 161, 'p-a', '任务引用快捷链接', 'dev-frontend', 'developer'),
  ticket('t-b1', 161, 'p-b', '插件侧渲染', 'req-review', 'product_manager'),
  ticket('t-a2', 162, 'p-a', '只有一张', 'done', 'tester'),
]

afterEach(() => {
  resetTicketDirectoryForTests()
  setNavigationRuntime(undefined)
  setChatSessionOpener(undefined)
  setChatArchivedSessionIds(undefined)
})

function seed(currentProjectId: string | undefined): void {
  setTicketDirectoryForTests({
    tickets,
    projects,
    ...(currentProjectId ? { currentProjectId } : {}),
    roleLabels: { developer: '研发部', product_manager: '产品经理', tester: '测试部' },
  })
  // P5 门控按「当前聊天会话所属工作区」判定（N3）。
  setChatWorkspaceId(currentProjectId ? 'ws-chat' : undefined)
}

describe('user text matcher (#N)', () => {
  it('matches the same lexical rules as the workbench', () => {
    expect(ticketRefUserTextRule.match('见#161。', 0)).toMatchObject({ id: 'alflow-ticket', start: 1, end: 5, data: { number: 161 } })
    expect(ticketRefUserTextRule.match('见 #161 和 #162', 5)).toMatchObject({ start: 9, data: { number: 162 } })
    expect(ticketRefUserTextRule.match('abc#161 #161abc &#161; docs/#161 #99999 #0001', 0)).toBeUndefined()
  })
})

describe('user text renderer', () => {
  it('renders a link only when an AlFlow project is active and the ticket resolves', () => {
    seed('p-b')
    const html = renderToStaticMarkup(React.createElement(TicketUserTextNode, {
      node: { id: 'alflow-ticket', data: { number: 161 } },
      raw: '#161',
    }))
    expect(html).toContain('href="alflow://ticket/161"')
    expect(html).toContain('>#161</a>')
  })

  it('keeps raw text when no project / unresolved / not AlFlow', () => {
    seed(undefined)
    const noProject = renderToStaticMarkup(React.createElement(TicketUserTextNode, {
      node: { id: 'alflow-ticket', data: { number: 161 } },
      raw: '#161',
    }))
    expect(noProject).not.toContain('href="alflow://ticket/161"')
    expect(noProject).toContain('#161')

    seed('p-b')
    const unresolved = renderToStaticMarkup(React.createElement(TicketUserTextNode, {
      node: { id: 'alflow-ticket', data: { number: 999 } },
      raw: '#999',
    }))
    expect(unresolved).not.toContain('<a')
    expect(unresolved).toContain('#999')

    // N3：面板当前项目仍是 AlFlow 项目，但当前聊天会话不属于 AlFlow 工作区 → 保持原文。
    setTicketDirectoryForTests({ tickets, projects, currentProjectId: 'p-b' })
    setChatWorkspaceId('ws-other')
    const other = renderToStaticMarkup(React.createElement(TicketUserTextNode, {
      node: { id: 'alflow-ticket', data: { number: 161 } },
      raw: '#161',
    }))
    expect(other).not.toContain('href="alflow://ticket/161"')
    expect(other).toContain('#161')
  })
})

describe('alflow-ticket fence card', () => {
  const fallback = React.createElement('pre', null, 'raw code')

  it('renders streaming / invalid / unresolved fences as the default children', () => {
    seed('p-b')
    const streaming = renderToStaticMarkup(React.createElement(TicketFenceLayer, { code: '#161', streaming: true }, fallback))
    expect(streaming).toContain('raw code')
    expect(streaming).not.toContain('data-af-ticket-card')

    const invalid = renderToStaticMarkup(React.createElement(TicketFenceLayer, { code: '#0001', streaming: false }, fallback))
    expect(invalid).toContain('raw code')

    const unresolved = renderToStaticMarkup(React.createElement(TicketFenceLayer, { code: '#9999', streaming: false }, fallback))
    expect(unresolved).toContain('raw code')
  })

  it('renders a card with #N / project / status / title / current node / role / progress', () => {
    seed('p-b')
    const html = renderToStaticMarkup(React.createElement(TicketFenceLayer, { code: '  #162  ', streaming: false }, fallback))
    expect(html).toContain('data-af-ticket-card="1"')
    expect(html).toContain('href="alflow://ticket/162"')
    expect(html).toContain('AlFlow 文档')
    expect(html).toContain('只有一张')
    expect(html).toContain('已完成')
    expect(html).toContain('负责角色')
    expect(html).toContain('测试部')
    expect(html).toContain('—')
  })

  it('shows a chooser action for multiple projects with the same number', () => {
    seed('p-b')
    const html = renderToStaticMarkup(React.createElement(TicketFenceLayer, { code: '#161', streaming: false }, fallback))
    expect(html).toContain('2 个同号任务')
    expect(html).toContain('点击选择要打开的任务')
    expect(html).toContain('href="alflow://ticket/161"')
    // 多候选卡不展示单票字段
    expect(html).not.toContain('任务引用快捷链接')
  })

  it('shows the loading card while the directory is not ready', () => {
    // 不 seed：status=empty；但 TicketFenceLayer 在 SSR 下不跑 useEffect，仍是 loading 卡
    const html = renderToStaticMarkup(React.createElement(TicketFenceLayer, { code: '#161', streaming: false }, fallback))
    expect(html).toContain('正在读取任务信息…')
    expect(html).not.toContain('raw code')
  })
})

describe('reference navigation guards (review B1)', () => {
  it('resolves inbox / project targets with known snapshots and falls through when unknown', () => {
    expect(resolveInboxReference('ev-1', new Set(['ev-1']))).toEqual({ eventId: 'ev-1' })
    expect(resolveInboxReference('ev-missing', new Set(['ev-1']))).toEqual({ notice: '未找到该收件箱事件，已打开收件箱' })
    expect(resolveInboxReference(undefined, new Set(['ev-1']))).toEqual({})
    expect(resolveInboxReference('ev-1', undefined)).toEqual({ eventId: 'ev-1' })

    const projects = new Map([['p-a', { archived: false }], ['p-arch', { archived: true }]])
    expect(resolveProjectReference('p-a', projects)).toEqual({ ok: true })
    expect(resolveProjectReference('p-arch', projects).ok).toBe(false)
    expect(resolveProjectReference('p-missing', projects).ok).toBe(false)
    expect(resolveProjectReference('p-missing', undefined).ok).toBe(true)
  })

  it('does not call openSession for archived sessions', () => {
    const open = vi.fn()
    const notify = vi.fn()
    openSessionReference(open, 's-arch', notify, () => ['s-arch'])
    expect(open).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledWith('无法打开该会话：已归档或不存在')
    openSessionReference(open, 's-ok', notify, () => ['s-arch'])
    expect(open).toHaveBeenCalledWith('s-ok')
    expect(isArchivedSessionReference('s-arch', ['s-arch'])).toBe(true)
    expect(isArchivedSessionReference('s-ok', undefined)).toBe(false)
  })

  it('routes DSH inbox / project / session links through the guards', () => {
    const calls: Array<Record<string, unknown>> = []
    setNavigationRuntime({
      navigateFromReference: async (input: Record<string, unknown>) => {
        calls.push(input)
        return { ok: true }
      },
    } as unknown as NavigationRuntime)
    setTicketDirectoryForTests({
      tickets,
      projects: [...projects, project('p-arch', '已归档项目', true)],
      currentProjectId: 'p-b',
      inboxEventIds: ['ev-1'],
    })

    // inbox：未知事件 → 打开列表（不带 event）；已知事件 → 带 event 高亮。
    dshTicketRefHandlers.openInbox('ev-missing')
    expect(calls.at(-1)).toMatchObject({ action: 'open_inbox' })
    expect(calls.at(-1)?.event).toBeUndefined()
    dshTicketRefHandlers.openInbox('ev-1')
    expect(calls.at(-1)).toMatchObject({ action: 'open_inbox', event: 'ev-1' })

    // project：不存在 / 已归档 → 不导航；有效项目 → open_board。
    dshTicketRefHandlers.openProject('p-missing')
    dshTicketRefHandlers.openProject('p-arch')
    expect(calls).toHaveLength(2)
    dshTicketRefHandlers.openProject('p-a')
    expect(calls.at(-1)).toMatchObject({ action: 'open_board', project: 'p-a' })

    // session：归档 → 不调用 openSession；正常会话 → 调用一次。
    const openSession = vi.fn()
    setChatSessionOpener(openSession)
    setChatArchivedSessionIds(() => ['s-arch'])
    dshTicketRefHandlers.openSession('s-arch')
    expect(openSession).not.toHaveBeenCalled()
    dshTicketRefHandlers.openSession('s-open')
    expect(openSession).toHaveBeenCalledWith('s-open')
  })
})
