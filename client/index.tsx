// client 入口：Mac/Windows 统一以右侧任务面板接入 DSH，不注册独立工作台模式。
import { WorkbenchPanel, type PanelProps } from './panel'
import { startUpdateWatcher } from './update-status'
import { setResourceOpener, setUrlOpener } from './open'
import { createDsh2WorkbenchService, type Dsh2WorkbenchServices } from './dsh2-service'
import type { WorkbenchService } from './platform'
import {
  EMPTY_WORKSPACE_PROJECT_ACTIONS,
  ensureWorkspaceProject,
  resolveWorkspaceProject,
  workspaceActionFromTabParams,
  workspaceInfoFromTabParams,
  workspaceTabParams,
  workspaceTargetForSession,
  type WorkspacePanelAction,
  type WorkspaceMenuTarget,
} from './workspace-menu'
import { registerDomWorkspaceMenuFallback } from './dom-workspace-menu'
import { registerDshChatRefs, setChatArchivedSessionIds, setChatSessionOpener } from './dsh-chat-refs'
import { ensureTicketDirectory, setChatWorkspaceId } from './ticket-directory'
import {
  createCommandNavigationSource,
  createNavigationRuntime,
  navigationNavIdFromTabParams,
  navigationProjectIdFromTabParams,
  navigationTabParams,
  pageNavigationClientId,
  setNavigationRuntime,
} from './navigation'

// 不在模块顶层写死依赖；两代 DSH 都通过公开的 sidebarRight / contextMenus 提供
// “会话左侧、任务面板右侧”和“工作区菜单添加项目”。插件绝不替换 main 面板。

interface RightTabInfo {
  readonly tab: {
    readonly navigation: {
      readonly params?: unknown
    }
  }
}

interface RightTabProps {
  useTabInfo?: () => RightTabInfo
}

interface SidebarRightApi {
  openTab(kind: string, options?: { params?: Record<string, unknown> }): void
  openResource?(address: string, options?: Record<string, unknown>): void
}

interface SidebarRightTabsApi {
  register(definition: {
    id: string
    kind: string
    multiple?: boolean
    title: () => string
    guide?: Array<{
      id: string
      order: number
      title: () => string
      description?: () => string
    }>
  }): () => void
}

interface WorkspaceMenuContribution {
  id: string
  target: 'workspace'
  order: number
  resolve(
    target: WorkspaceMenuTarget,
  ): Promise<Array<{
    id: string
    label: string
    separatorBefore?: boolean
    failureLabel?: string
    run: () => void | Promise<void>
  }>>
}

interface ContextMenusApi {
  register(contribution: WorkspaceMenuContribution): () => void
}

interface WorkbenchContext {
  effect(fn: () => unknown): unknown
  get?(name: string): unknown
  inject?(
    deps: string[],
    callback: (scoped: WorkbenchContext) => unknown,
  ): { dispose?(): unknown }
  uiSession?: Dsh2WorkbenchServices['uiSession']
  uiWorkspace?: Dsh2WorkbenchServices['uiWorkspace']
  workspaces?: Dsh2WorkbenchServices['workspaces']
  slots: {
    inject(name: string, setup: () => unknown): unknown
    register(options: Record<string, unknown>, component: (props: any) => React.ReactNode): unknown
  }
  sidebarRight?: SidebarRightApi
  sidebarRightTabs?: SidebarRightTabsApi
  contextMenus?: ContextMenusApi
  /** DSH Desktop 2.0.18 等旧壳的工作台模式；仅在侧栏版服务不可用时启用。 */
  desktopWorkbenches?: WorkbenchService & {
    register(
      meta: Record<string, unknown>,
      panel: (props: PanelProps) => React.ReactNode,
    ): unknown
  }
}

const ALFLOW_TAB_KIND = 'alflow-workbench'
const ALFLOW_TAB_ID = 'dsh-workbench-alflow:right-panel'
const WORKSPACE_MENU_ID = 'alflow.workspace-project'

function openWorkspacePanel(
  sidebarRight: SidebarRightApi,
  target: WorkspaceMenuTarget,
  projectId?: string,
  action?: WorkspacePanelAction,
) {
  sidebarRight.openTab(ALFLOW_TAB_KIND, { params: workspaceTabParams(target, projectId, action) })
}

/**
 * DSH 只有在当前会话曾展开右侧栏后才创建该会话的 SidebarRight surface。
 * 首次自动展开时先点宿主自己的“会话面板”开关，让 surface 挂载；随后
 * `openTab` 在同一栏内换成 AlFlow 标签。按 session id 定向，避免快速切换时
 * 点错会话的开关。
 */
function mountSessionSidebar(sessionId: string) {
  if (typeof document === 'undefined') return false
  const toggles = Array.from(
    document.querySelectorAll<HTMLElement>('[data-session-panel-toggle]'),
  )
  const toggle = toggles.find((element) => (
    element.id.includes(sessionId)
    && element.getAttribute('aria-expanded') !== 'true'
  )) ?? toggles.find((element) => element.getAttribute('aria-expanded') !== 'true')
  if (!toggle) return false
  toggle.click()
  return true
}

function createAlFlowRightTab(services: Dsh2WorkbenchServices) {
  const service = createDsh2WorkbenchService(services)
  return function AlFlowRightTab(props: RightTabProps) {
    const params = props.useTabInfo?.().tab.navigation.params
    return (
      <WorkbenchPanel
        service={service}
        active
        workspaceOverride={workspaceInfoFromTabParams(params)}
        initialWorkspaceAction={workspaceActionFromTabParams(params)}
        initialNavId={navigationNavIdFromTabParams(params)}
        initialProjectId={navigationProjectIdFromTabParams(params)}
      />
    )
  }
}

/** 在右侧边栏注册真正的标签页；DSH 主区域继续显示当前会话。 */
function registerRightSidebar(
  ctx: WorkbenchContext,
  services: Dsh2WorkbenchServices,
) {
  if (!ctx.sidebarRightTabs || !ctx.slots) return
  const Panel = createAlFlowRightTab(services)
  ctx.effect(() =>
    ctx.sidebarRightTabs!.register({
      id: ALFLOW_TAB_ID,
      kind: ALFLOW_TAB_KIND,
      title: () => 'AlFlow 任务',
      guide: [{
        id: 'open',
        order: 80,
        title: () => 'AlFlow 任务看板',
        description: () => '查看当前工作区的 AlFlow 项目与任务',
      }],
    }),
  )
  ctx.effect(() =>
    ctx.slots.inject('sidebar.right.pane.tab', () =>
      ctx.slots.register(
        { name: 'sidebar.right.pane.tab', key: ALFLOW_TAB_ID },
        Panel,
      ),
    ),
  )
}

/** 工作区下拉/右键菜单：已绑定项目给打开入口，未绑定时给新建入口。 */
function registerWorkspaceMenu(ctx: WorkbenchContext) {
  if (!ctx.contextMenus || !ctx.sidebarRight) return
  const sidebarRight = ctx.sidebarRight
  ctx.effect(() =>
    ctx.contextMenus!.register({
      id: WORKSPACE_MENU_ID,
      target: 'workspace',
      order: 520,
      async resolve(target) {
        const project = await resolveWorkspaceProject(target)
        if (project) {
          return [{
            id:
              'open',
            label:
              '打开 AlFlow 任务看板',
            separatorBefore: true,
            failureLabel:
              '打开 AlFlow 任务看板失败',
            run: async () => {
              openWorkspacePanel(sidebarRight, target, project.id)
            },
          }]
        }
        return [
          {
            id: 'create',
            label: EMPTY_WORKSPACE_PROJECT_ACTIONS[0].label,
            separatorBefore: true,
            failureLabel: '新建 AlFlow 项目失败',
            run: async () => {
              const { project: created } = await ensureWorkspaceProject(target)
              openWorkspacePanel(sidebarRight, target, created.id)
            },
          },
        ]
      },
    }),
  )
}

/**
 * 切到原生会话时，若它所在工作区有 AlFlow 项目，自动展开右侧任务看板。
 * DSH 的 `sidebarRight` 只有导航方法，不暴露布局快照；当前会话以
 * `uiSession.current` 为准。切换会话后的首轮 `openTab` 可能因右侧 Session
 * surface 尚未挂载而抛错，因此按短间隔重试并持续核对选择没有被切走。
 */
export function registerBoundWorkspaceAutoOpen(
  ctx: WorkbenchContext,
  services: Dsh2WorkbenchServices,
) {
  const sidebarRight = ctx.sidebarRight
  if (!sidebarRight) return

  let revision = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let activeSession: string | undefined
  let settledRevision = -1
  let mountedRevision = -1

  const selectedSession = () => services.uiSession.current.getSnapshot().key

  const openWhenMounted = (
    target: WorkspaceMenuTarget,
    projectId: string,
    expectedSession: string,
    expectedRevision: number,
    attempt = 0,
  ) => {
    const current = () => (
      revision === expectedRevision
      && selectedSession() === expectedSession
    )
    if (!current()) return
    try {
      openWorkspacePanel(sidebarRight, target, projectId)
      settledRevision = expectedRevision
    } catch (error) {
      if (!current() || attempt >= 12) {
        console.error('[alflow-workbench] 自动打开任务看板失败：', error)
        return
      }
      if (mountedRevision !== expectedRevision && mountSessionSidebar(expectedSession)) {
        mountedRevision = expectedRevision
      }
      timer = setTimeout(() => {
        openWhenMounted(target, projectId, expectedSession, expectedRevision, attempt + 1)
      }, attempt === 0 ? 0 : 80 * (attempt + 1))
    }
  }

  const syncSelectedSession = () => {
    const sessionId = selectedSession()
    if (sessionId !== activeSession) {
      activeSession = sessionId
      revision += 1
      settledRevision = -1
      mountedRevision = -1
    }
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    const currentRevision = revision
    if (!sessionId || settledRevision === currentRevision) return
    const workspace = workspaceTargetForSession(
      services.uiWorkspace.workspaces.list.getSnapshot().items,
      sessionId,
    )
    if (!sessionId || !workspace) return
    void resolveWorkspaceProject(workspace)
      .then((project) => {
        if (revision !== currentRevision || selectedSession() !== sessionId) return
        if (!project) {
          settledRevision = currentRevision
          return
        }
        openWhenMounted(workspace, project.id, sessionId, currentRevision)
      })
      .catch((error) => {
        if (revision === currentRevision) {
          console.error('[alflow-workbench] 读取工作区 AlFlow 项目失败：', error)
        }
      })
  }

  ctx.effect(() => {
    const unsubscribeSession =
      services.uiSession.current.subscribe?.(syncSelectedSession) ?? (() => {})
    const unsubscribeWorkspaces =
      services.uiWorkspace.workspaces.list.subscribe?.(syncSelectedSession) ?? (() => {})
    syncSelectedSession()
    return () => {
      revision += 1
      if (timer) clearTimeout(timer)
      unsubscribeSession()
      unsubscribeWorkspaces()
    }
  })
}

export function apply(ctx: WorkbenchContext) {
  let modernSidebarReady = false
  let legacyDisposer: unknown
  let legacyTimer: ReturnType<typeof setTimeout> | undefined
  let sidebarRightRef: SidebarRightApi | undefined
  let workspaceRowsRef: (() => Array<{ workspaceId: string; title?: string; path?: string; sessionIds?: readonly string[] }>) | undefined

  // #16 客户端统一导航：入口层起长轮询（与面板挂载解耦）。
  const navigationRuntime = createNavigationRuntime({
    source: createCommandNavigationSource(pageNavigationClientId()),
    clientId: pageNavigationClientId(),
    shell: () => (modernSidebarReady || legacyDisposer === undefined ? 'sidebar' : 'workbench'),
    openTab: (intent) => {
      const sidebarRight = sidebarRightRef
      if (!sidebarRight) throw new Error('当前 DSH 壳没有可用的右侧栏，无法打开 AlFlow 标签。')
      sidebarRight.openTab(ALFLOW_TAB_KIND, {
        params: navigationTabParams(intent, workspaceRowsRef?.() ?? []),
      })
    },
  })
  setNavigationRuntime(navigationRuntime)
  ctx.effect(() => {
    const stop = navigationRuntime.start()
    return () => {
      stop()
      setNavigationRuntime(undefined)
    }
  })
  const releaseLegacyFallback = () => {
    if (legacyTimer) {
      clearTimeout(legacyTimer)
      legacyTimer = undefined
    }
    if (typeof legacyDisposer === 'function') {
      try {
        legacyDisposer()
      } catch {
        // 插件卸载时宿主可能已经先释放了旧服务。
      }
    }
    legacyDisposer = undefined
  }

  const setupSidebarRight = (sidebarRight: SidebarRightApi) => {
    sidebarRightRef = sidebarRight
    setUrlOpener((url) => {
      try {
        sidebarRight.openTab('browser', { params: { url } })
      } catch {
        window.open(url, '_blank', 'noopener,noreferrer')
      }
    })
    if (typeof sidebarRight.openResource === 'function') {
      // openResource 对无人认领的地址会抛错：不在这里吞掉，交给 openDocHref 兜底到系统应用并留痕。
      setResourceOpener((address) => sidebarRight.openResource!(address))
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sidebarRight'], (scoped) => {
      if (scoped.sidebarRight) setupSidebarRight(scoped.sidebarRight)
    })
  } else if (ctx.sidebarRight) {
    setupSidebarRight(ctx.sidebarRight)
  }

  // #131：OS 通知整体移除（原 result 活动弹窗通道已删除）。本轮不新增任何 OS 通知。
  // 自动更新与面板是否打开无关：宿主报告 restarting 后，由常驻客户端触发 DSH 自带重载。
  ctx.effect(() => startUpdateWatcher())

  const setupRightSidebar = (scoped: WorkbenchContext) => {
    if (
      !scoped.slots
      || !scoped.sidebarRightTabs
      || !scoped.uiSession
      || !scoped.uiWorkspace
      || !scoped.workspaces
      || !scoped.sidebarRight
    ) return
    modernSidebarReady = true
    releaseLegacyFallback()
    workspaceRowsRef = () => scoped.uiWorkspace!.workspaces.list.getSnapshot().items
    registerRightSidebar(scoped, {
      uiSession: scoped.uiSession,
      uiWorkspace: scoped.uiWorkspace,
      workspaces: scoped.workspaces,
    })
    registerBoundWorkspaceAutoOpen(scoped, {
      uiSession: scoped.uiSession,
      uiWorkspace: scoped.uiWorkspace,
      workspaces: scoped.workspaces,
    })
    // Cordis 严格上下文不能读取未声明注入的服务属性；`get()` 是安全探测。
    if (!scoped.get?.('contextMenus')) {
      scoped.effect(() => registerDomWorkspaceMenuFallback({
        getRows: () => scoped.uiWorkspace!.workspaces.list.getSnapshot().items,
        openPanel: (target, projectId, action) => (
          openWorkspacePanel(scoped.sidebarRight!, target, projectId, action)
        ),
      }))
    }
  }

  if (typeof ctx.inject !== 'function') {
    // 测试或旧宿主直接注入完整 context 时也走同一套注册。
    setupRightSidebar(ctx)
    registerWorkspaceMenu(ctx)
    return
  }

  // #164：DSH 聊天区任务引用（P2 卡片 / P3-P4 原生链接 / P5 用户文本）。
  // 只用公开扩展点，缺 uiConversation 的旧壳自动跳过；与工作台面板是否打开无关。
  let chatRefsInstalled = false
  ctx.inject(['slots', 'uiConversation', 'uiWorkspace', 'uiSession'], (chatCtx) => {
    if (chatRefsInstalled) return
    chatRefsInstalled = true
    const scoped = chatCtx as unknown as {
      slots: WorkbenchContext['slots']
      uiConversation?: unknown
      get?: (name: string) => unknown
      uiWorkspace?: {
        openSession?(sessionId: string): unknown
        workspaces?: { list?: { getSnapshot?(): { items: Array<{ workspaceId: string; sessionIds?: readonly string[] }>; archivedSessionIds?: string[] }; subscribe?(fn: () => void): (() => void) | undefined } }
      }
      uiSession?: { current?: { getSnapshot?(): { key?: string }; subscribe?(fn: () => void): (() => void) | undefined } }
      effect: (fn: () => unknown) => unknown
    }
    setChatSessionOpener((sessionId) => scoped.uiWorkspace?.openSession?.(sessionId))
    setChatArchivedSessionIds(() => {
      try {
        const fromModel = (scoped.get?.('workspaces') as { list?: { getSnapshot?(): { archivedSessionIds?: string[] } } } | undefined)?.list?.getSnapshot?.().archivedSessionIds
        if (fromModel) return fromModel
      } catch {
        // 旧装配没有 workspaces.list 时退回 uiWorkspace 快照。
      }
      try {
        return scoped.uiWorkspace?.workspaces?.list?.getSnapshot?.().archivedSessionIds
      } catch {
        return undefined
      }
    })
    registerDshChatRefs({
      slots: scoped.slots,
      uiConversation: scoped.uiConversation as { userText?: { register(rule: unknown): () => void | void } } | undefined,
      effect: (fn) => scoped.effect(fn),
    })
    scoped.effect(() => {
      const syncScope = () => {
        const sessionId = scoped.uiSession?.current?.getSnapshot?.().key
        const rows = scoped.uiWorkspace?.workspaces?.list?.getSnapshot?.().items ?? []
        const row = rows.find((item) => item.sessionIds?.includes(sessionId ?? ''))
        setChatWorkspaceId(row?.workspaceId)
        if (row) void ensureTicketDirectory()
      }
      const stopSession = scoped.uiSession?.current?.subscribe?.(syncScope)
      const stopWorkspace = scoped.uiWorkspace?.workspaces?.list?.subscribe?.(syncScope)
      syncScope()
      return () => {
        stopSession?.()
        stopWorkspace?.()
      }
    })
  })

  // Mac 0.14 / Windows 2.x 共用：会话主区域不切换，任务看板进入右侧边栏。
  ctx.inject(
    ['slots', 'sidebarRight', 'sidebarRightTabs', 'uiSession', 'uiWorkspace', 'workspaces'],
    setupRightSidebar,
  )
  // 新版右侧栏的 context menu 贡献。旧 DSH Desktop 2.0.18 也提供
  // contextMenus/sidebarRight，但没有 sidebarRightTabs；必须一起等待，
  // 否则会把新版菜单注册进旧壳并导致整个插件激活失败。
  ctx.inject(['contextMenus', 'sidebarRight', 'sidebarRightTabs'], registerWorkspaceMenu)

  // Windows 上仍可能有 DSH Desktop 2.0.18：它没有新版右侧栏所需的服务，
  // 但提供 desktopWorkbenches。等新版注入机会出现；若始终没有，则保留旧入口，
  // 避免统一入口升级把旧 Windows 壳变成完全不可用。新版服务一旦就绪就立刻撤销。
  ctx.inject(['desktopWorkbenches'], (legacyCtx) => {
    const legacyWorkbenches = legacyCtx.desktopWorkbenches
    if (!legacyWorkbenches) return
    legacyCtx.effect(() => {
      legacyTimer = setTimeout(() => {
        legacyTimer = undefined
        if (modernSidebarReady || legacyCtx.get?.('sidebarRightTabs')) return
        legacyDisposer = legacyWorkbenches.register(
          {
            title: 'AlFlow 工作台',
            panelTitle: 'AlFlow',
            category: '开发',
            icon: '🗂',
            description: '本地任务、工作流节点、主会话协调、任务工作区与代码合并。',
            embedded: true,
            layout: { businessSide: 'left', businessWidth: 0.68 },
          },
          WorkbenchPanel as unknown as (props: PanelProps) => React.ReactNode,
        )
      }, 1200)
      return releaseLegacyFallback
    })
  })
}
