import { describe, expect, it, vi } from 'vitest'
import { createDsh2WorkbenchService } from '../client/dsh2-service'

function store<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(next: T) {
      value = next
      for (const listener of listeners) listener()
    },
  }
}

function fixture() {
  const current = store<{ key?: string }>({ key: 'session-a' })
  const workspaceList = store({
    items: [
      { workspaceId: 'ws-a', title: '项目 A', path: 'C:\\repo-a', sessionIds: ['session-a'] },
      { workspaceId: 'ws-b', title: '项目 B', path: 'C:\\repo-b', sessionIds: ['session-b'] },
    ],
  })
  const sessionList = store({ byId: { 'session-a': {}, 'session-b': {} } as Record<string, unknown> })
  const uiWorkspace = {
    openSession: vi.fn(),
    connectWorkspace: vi.fn(async (workspaceId: string) => {
      const id = `new-${workspaceId}`
      sessionList.set({ byId: { ...sessionList.getSnapshot().byId, [id]: {} } })
      return id
    }),
    pickDirectory: vi.fn(async () => 'C:\\repo-new'),
    workspaces: { list: workspaceList },
    sessions: { list: sessionList },
  }
  const workspaces = {
    create: vi.fn(async ({ path }: { path: string }) => {
      const row = { workspaceId: 'ws-new', title: 'repo-new', path, sessionIds: [] as string[] }
      workspaceList.set({ items: [...workspaceList.getSnapshot().items, row] })
      return row
    }),
  }
  return { current, uiWorkspace, workspaces, sessionList, workspaceList }
}

describe('DSH 2.x WorkbenchService 适配', () => {
  it('当前会话映射到工作区，并可创建和切换本地 DSH 会话', async () => {
    const f = fixture()
    const service = createDsh2WorkbenchService({
      uiSession: { current: f.current },
      uiWorkspace: f.uiWorkspace,
      workspaces: f.workspaces,
    })

    expect(service.currentSession()).toBe('session-a')
    expect(service.workspaceFor?.('session-a')).toEqual({ workspaceId: 'ws-a', title: '项目 A', path: 'C:\\repo-a' })
    expect(service.defaultWorkspace?.()?.workspaceId).toBe('ws-a')
    expect(service.ownsSession?.('session-b')).toBe(true)
    // sessions.list 是异步投影；尚未出现在缓存里的真实新会话也不能被误拦。
    expect(service.ownsSession?.('session-created-just-now')).toBe(true)

    const created = await service.newSession?.('ws-b')
    expect(created).toBe('new-ws-b')
    expect(f.uiWorkspace.connectWorkspace).toHaveBeenCalledWith('ws-b')
    expect(f.uiWorkspace.openSession).toHaveBeenCalledWith('new-ws-b')

    f.current.set({ key: 'session-b' })
    service.showSession?.('session-a')
    expect(f.uiWorkspace.openSession).toHaveBeenLastCalledWith('session-a')
  })

  it('选择目录后注册工作区并创建绑定会话', async () => {
    const f = fixture()
    const service = createDsh2WorkbenchService({
      uiSession: { current: f.current },
      uiWorkspace: f.uiWorkspace,
      workspaces: f.workspaces,
    })

    await expect(service.newWorkspaceSession?.()).resolves.toBe('new-ws-new')
    expect(f.workspaces.create).toHaveBeenCalledWith({ path: 'C:\\repo-new' })
    expect(f.uiWorkspace.connectWorkspace).toHaveBeenCalledWith('ws-new')
    expect(f.uiWorkspace.openSession).toHaveBeenCalledWith('new-ws-new')
  })
})
