import type { WorkbenchService, WorkspaceInfo } from './platform'

interface SnapshotStore<T> {
  getSnapshot(): T
  subscribe?(listener: () => void): () => void
}

interface SessionBinding {
  key?: string
}

interface WorkspaceRow {
  workspaceId: string
  title?: string
  path?: string
  sessionIds?: string[]
}

interface UiSessionLike {
  current: SnapshotStore<SessionBinding>
}

interface UiWorkspaceLike {
  openSession(sessionId: string): void
  connectWorkspace(workspaceId: string): Promise<string>
  pickDirectory?(): Promise<string>
  workspaces: {
    list: SnapshotStore<{ items: WorkspaceRow[]; archivedSessionIds?: string[] }>
  }
  sessions: {
    list: SnapshotStore<{ byId: Record<string, unknown> }>
  }
}

interface WorkspacesLike {
  create(input: { path: string }): Promise<WorkspaceRow>
  /** ClientWorkspaceModel（ctx.workspaces.list），归档会话 id 在这里（#16 §3.3 预检）。 */
  list?: SnapshotStore<{ items?: WorkspaceRow[]; archivedSessionIds?: string[] }>
}

export interface Dsh2WorkbenchServices {
  uiSession: UiSessionLike
  uiWorkspace: UiWorkspaceLike
  workspaces: WorkspacesLike
}

function workspaceInfo(row: WorkspaceRow): WorkspaceInfo {
  return {
    workspaceId: row.workspaceId,
    title: row.title || row.path || row.workspaceId,
    ...(row.path ? { path: row.path } : {}),
  }
}

/**
 * DSH 2.x 的 uiSession/uiWorkspace 到 AlFlow WorkbenchService 的桥。
 *
 * 1. WorkbenchPanel 继续使用同一套“当前会话 → 工作区 → 项目”逻辑；
 * 2. 新建会话走 uiWorkspace.connectWorkspace，而不是旧版 service.newSession；
 * 3. 所有调用都在本机完成，不依赖 AlFlow 账号或同步服务。
 */
export function createDsh2WorkbenchService(services: Dsh2WorkbenchServices): WorkbenchService {
  const sessionId = () => services.uiSession.current.getSnapshot().key
  const workspaceRows = () => services.uiWorkspace.workspaces.list.getSnapshot().items
  const workspaceFor = (id: string | undefined): WorkspaceInfo | undefined => {
    if (!id) return undefined
    const row = workspaceRows().find((item) => item.sessionIds?.includes(id))
    return row ? workspaceInfo(row) : undefined
  }
  const defaultWorkspace = (): WorkspaceInfo | undefined => {
    const current = workspaceFor(sessionId())
    if (current) return current
    const first = workspaceRows()[0]
    return first ? workspaceInfo(first) : undefined
  }

  // 归档会话预检（#16 §3.3）：DSH ClientWorkspaceModel 的 archivedSessionIds。
  // 优先 ctx.workspaces.list（ClientWorkspaceModel 本体），旧装配没有 list 时退回 uiWorkspace 的快照。
  const archivedSessionIds = (): string[] => {
    try {
      const fromWorkspaces = services.workspaces.list?.getSnapshot().archivedSessionIds
      if (fromWorkspaces) return fromWorkspaces
    } catch {
      // 快照不可用时按未归档处理，后续 openSession 的 unknown session 仍会兜底。
    }
    try {
      return services.uiWorkspace.workspaces.list.getSnapshot().archivedSessionIds ?? []
    } catch {
      return []
    }
  }

  return {
    currentSession: sessionId,
    showSession: (id) => services.uiWorkspace.openSession(id),
    archivedSessionIds,
    // DSH 2.x 只有一个本机会话宿主。sessions.list 是异步投影，刚在工作台创建的会话
    // 可能尚未进入 byId；用这个缓存判断归属会把真实绑定会话误拦掉，导致左侧不高亮。
    ownsSession: () => true,
    workspaceFor,
    defaultWorkspace,
    async newSession(workspaceId) {
      const target = workspaceId ?? defaultWorkspace()?.workspaceId
      if (!target) throw new Error('当前 DSH 没有可用工作区。')
      const id = await services.uiWorkspace.connectWorkspace(target)
      services.uiWorkspace.openSession(id)
      return id
    },
    async newWorkspaceSession() {
      if (!services.uiWorkspace.pickDirectory) throw new Error('当前 DSH 不支持选择文件夹。')
      const path = await services.uiWorkspace.pickDirectory()
      const workspace = await services.workspaces.create({ path })
      const id = await services.uiWorkspace.connectWorkspace(workspace.workspaceId)
      services.uiWorkspace.openSession(id)
      return id
    },
    subscribe(listener) {
      return services.uiSession.current.subscribe?.(listener) ?? (() => {})
    },
    getSnapshot() {
      return { state: { active: 'dsh2-main' } }
    },
    run(promise) {
      void promise.catch((error) => console.error('[alflow-workbench] 平台会话操作失败：', error))
    },
  }
}
