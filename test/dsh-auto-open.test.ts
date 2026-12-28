import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, registerBoundWorkspaceAutoOpen } from '../client/index'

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

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('切换原生会话时自动打开 AlFlow 任务面板', () => {
  it('会话属于已绑定项目的工作区时自动在右侧打开，不替换主会话', async () => {
    const current = store<{ key?: string }>({ key: undefined })
    const workspaceList = store({
      items: [
        { workspaceId: 'ws-bound', title: '已绑定工作区', path: '/repo/bound', sessionIds: ['session-bound'] },
        { workspaceId: 'ws-empty', title: '空工作区', path: '/repo/empty', sessionIds: ['session-empty'] },
      ],
    })
    const openTab = vi.fn()
    let cleanup: (() => void) | undefined
    const ctx = {
      effect(fn: () => unknown) {
        cleanup = fn() as (() => void)
      },
      slots: { inject: vi.fn(), register: vi.fn() },
      sidebarRight: { openTab },
    }
    const services = {
      uiSession: { current },
      uiWorkspace: {
        openSession: vi.fn(),
        connectWorkspace: vi.fn(),
        workspaces: { list: workspaceList },
        sessions: { list: store({ byId: {} }) },
      },
      workspaces: { create: vi.fn() },
    }
    vi.stubGlobal('fetch', vi.fn(async () => ({
      json: async () => ({
        ok: true,
        state: {
          projects: [{
            id: 'project-bound',
            name: '已绑定项目',
            workspaceId: 'ws-bound',
            createdAt: 1,
            archived: false,
          }],
        },
      }),
    })))

    registerBoundWorkspaceAutoOpen(ctx as never, services as never)

    current.set({ key: 'session-empty' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(openTab).not.toHaveBeenCalled()

    current.set({ key: 'session-bound' })
    await vi.waitFor(() => expect(openTab).toHaveBeenCalledTimes(1))
    expect(openTab).toHaveBeenCalledWith('alflow-workbench', {
      params: {
        workspaceId: 'ws-bound',
        workspaceTitle: '已绑定工作区',
        workspacePath: '/repo/bound',
        projectId: 'project-bound',
      },
    })

    cleanup?.()
  })

  it('右侧 Session surface 晚于会话选择挂载时重试，且工作区列表后到也能触发', async () => {
    const current = store<{ key?: string }>({ key: 'session-bound' })
    const workspaceList = store<{ items: Array<{
      workspaceId: string
      title: string
      path: string
      sessionIds: string[]
    }> }>({ items: [] })
    let attempts = 0
    const panelToggle = {
      id: 'dsh-session-panel-toggle-session-bound',
      getAttribute: vi.fn(() => 'false'),
      click: vi.fn(),
    }
    const openTab = vi.fn(() => {
      attempts += 1
      if (attempts < 3) throw new Error('sidebar is not mounted')
    })
    vi.stubGlobal('document', {
      querySelectorAll: vi.fn(() => [panelToggle]),
    })
    let cleanup: (() => void) | undefined
    const ctx = {
      effect(fn: () => unknown) {
        cleanup = fn() as (() => void)
      },
      sidebarRight: { openTab },
    }
    const services = {
      uiSession: { current },
      uiWorkspace: {
        openSession: vi.fn(),
        connectWorkspace: vi.fn(),
        workspaces: { list: workspaceList },
        sessions: { list: store({ byId: {} }) },
      },
      workspaces: { create: vi.fn() },
    }
    vi.stubGlobal('fetch', vi.fn(async () => ({
      json: async () => ({
        ok: true,
        state: {
          projects: [{
            id: 'project-bound',
            name: '已绑定项目',
            workspaceId: 'ws-bound',
            createdAt: 1,
            archived: false,
          }],
        },
      }),
    })))

    registerBoundWorkspaceAutoOpen(ctx as never, services as never)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(openTab).not.toHaveBeenCalled()

    workspaceList.set({
      items: [{
        workspaceId: 'ws-bound',
        title: '已绑定工作区',
        path: '/repo/bound',
        sessionIds: ['session-bound'],
      }],
    })

    await vi.waitFor(() => expect(openTab).toHaveBeenCalledTimes(3), { timeout: 1000 })
    expect(panelToggle.click).toHaveBeenCalledTimes(1)
    cleanup?.()
  })
})

describe('旧版 Windows DSH 的工作台兜底', () => {
  function baseContext(register: ReturnType<typeof vi.fn>, modern = false) {
    const context = {
      effect(fn: () => unknown) {
        return fn()
      },
      inject: vi.fn((deps: string[], callback: (scoped: unknown) => unknown) => {
        if (deps.length === 1 && deps[0] === 'desktopWorkbenches') callback(context)
      }),
      get: vi.fn((name: string) => name === 'sidebarRightTabs' && modern ? {} : undefined),
      desktopWorkbenches: { register },
      slots: { inject: vi.fn(), register: vi.fn() },
    }
    return context
  }

  it('新版右侧栏服务不存在时，延迟注册 desktopWorkbenches 入口', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ ok: false }) })))
    const register = vi.fn((_meta: Record<string, unknown>, _panel: unknown) => vi.fn())
    apply(baseContext(register) as never)
    await vi.advanceTimersByTimeAsync(1300)
    expect(register).toHaveBeenCalledTimes(1)
    expect(register.mock.calls[0]?.[0]).toMatchObject({ title: 'AlFlow 工作台', embedded: true })
  })

  it('新版右侧栏服务存在时不注册旧工作台模式', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ ok: false }) })))
    const register = vi.fn((_meta: Record<string, unknown>, _panel: unknown) => vi.fn())
    apply(baseContext(register, true) as never)
    await vi.advanceTimersByTimeAsync(1300)
    expect(register).not.toHaveBeenCalled()
  })
})
