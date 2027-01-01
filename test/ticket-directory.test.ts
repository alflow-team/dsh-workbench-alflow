// #164 任务引用目录：渲染 / hover 不请求；其它项目批量一次；revision 变化节流刷新；失败不留空占位可重试。
import { afterEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  OTHER_PROJECT_REFRESH_MS,
  OTHER_PROJECT_RETRY_MS,
  getTicketDirectorySnapshot,
  publishWorkbenchState,
  resetTicketDirectoryForTests,
  setTicketDirectoryForTests,
} from '../client/ticket-directory'
import { RichText } from '../client/rich-text'
import { TicketRefHandlersContext, type TicketRefHandlers } from '../client/ticket-ref-context'
import type { StateResponse } from '../client/api'
import type { Project, Ticket } from '../src/domain/types'

const project = (id: string, name: string, archived = false): Project => ({ id, name, archived } as unknown as Project)
const ticket = (id: string, number: number, projectId: string, title: string): Ticket => ({
  id,
  projectId,
  number,
  title,
  status: 'dev-frontend',
  archived: false,
  workflowSteps: [{ id: 'dev-frontend', name: 'dev-frontend', title: '前端开发' }],
} as unknown as Ticket)

const pA = project('p-a', '项目甲')
const pB = project('p-b', '项目乙')
const tA = ticket('t-a', 164, 'p-a', '甲项目的 #164')
const tB = ticket('t-b', 164, 'p-b', '乙项目的 #164')

function store(projects: Project[], tickets: Ticket[], inbox: Array<{ id: string }> = []): StateResponse['state'] {
  return {
    schemaVersion: 1,
    projects,
    tickets,
    inbox,
    activities: [],
    workflows: [],
    roles: [],
  } as unknown as StateResponse['state']
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

async function until(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = performance.now()
  while (!predicate()) {
    if (performance.now() - start > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

const handlers: TicketRefHandlers = {
  openTicket: vi.fn(),
  openSession: vi.fn(),
  openInbox: vi.fn(),
  openDocument: vi.fn(),
  openProject: vi.fn(),
  notify: vi.fn(),
}

afterEach(() => {
  resetTicketDirectoryForTests()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ticket directory cache', () => {
  it('renders rich text from the in-memory directory with zero fetch calls (N7)', () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    setTicketDirectoryForTests({ tickets: [tB], projects: [pA, pB], currentProjectId: 'p-b' })
    const html = renderToStaticMarkup(React.createElement(
      TicketRefHandlersContext.Provider,
      { value: handlers },
      React.createElement(RichText, { text: '见 #164 和 **#164**。' }),
    ))
    expect(html).toContain('href="alflow://ticket/164"')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('batch-fetches other projects once, keeps the current project live, and refreshes on revision after the throttle (N1)', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      ok: true,
      state: store([pA, pB], [tA], [{ id: 'ev-a' }]),
    }))
    vi.stubGlobal('fetch', fetchMock)
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const current = store([pA, pB], [tB], [{ id: 'ev-b' }])

    publishWorkbenchState(current, 'p-b', {}, 1)
    await until(() => getTicketDirectorySnapshot().index.byNumber.get(164)?.length === 2)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    // 其它项目的 inbox 事件也随同一批 state 缓存（DSH inbox 守卫的数据来源）。
    expect(getTicketDirectorySnapshot().inboxEventIds.has('ev-a')).toBe(true)
    expect(getTicketDirectorySnapshot().inboxEventIds.has('ev-b')).toBe(true)

    // 同一 revision 的轮询不重复拉取。
    publishWorkbenchState(current, 'p-b', {}, 1)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // revision 变了但还在节流窗口内：不请求。
    now += 1_000
    publishWorkbenchState(current, 'p-b', {}, 2)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 超过节流窗口：刷新其它项目一次。
    now += OTHER_PROJECT_REFRESH_MS + 1
    publishWorkbenchState(current, 'p-b', {}, 3)
    await until(() => fetchMock.mock.calls.length >= 2)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // 当前项目始终实时覆盖（不发请求）。
    publishWorkbenchState(store([pA, pB], [tB, ticket('t-b2', 165, 'p-b', '新建')], []), 'p-b', {}, 4)
    expect(getTicketDirectorySnapshot().index.byNumber.get(165)?.length).toBe(1)
  })

  it('does not keep an empty placeholder after a failed read and retries after the retry interval (N1)', async () => {
    let attempts = 0
    const fetchMock = vi.fn(async () => {
      attempts += 1
      if (attempts === 1) throw new Error('simulated network failure')
      return jsonResponse({ ok: true, state: store([pA, pB], [tA], []) })
    })
    vi.stubGlobal('fetch', fetchMock)
    let now = 2_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const current = store([pA, pB], [tB])

    publishWorkbenchState(current, 'p-b', {}, 1)
    await until(() => fetchMock.mock.calls.length === 1)
    await until(() => getTicketDirectorySnapshot().index.byNumber.get(164)?.length === 1)

    // 未到重试间隔：同一 revision 的面板刷新不重复请求。
    publishWorkbenchState(current, 'p-b', {}, 1)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 到重试间隔：补读成功，候选恢复为 2 个。
    now += OTHER_PROJECT_RETRY_MS + 1
    publishWorkbenchState(current, 'p-b', {}, 1)
    await until(() => getTicketDirectorySnapshot().index.byNumber.get(164)?.length === 2)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
