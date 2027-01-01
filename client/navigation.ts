// #16 客户端统一导航：一个应用器，两条调用方（UI 按钮 / agent 长轮询）。
//
// Host 契约（#15，冻结）：ui.navigate(source:'ui') 返回 applied:false 的 NavigateResult →
// 本地 applyNavigation → ui.navigate.ack → applied:true；
// agent 路径由 ui.navigate.next 长轮询拿到同一个 NavigationIntent，再走同一个应用器与 ack。
//
// 传输层保留长轮询；NavigationSource 是可替换的传输抽象（将来换 stream 不用动应用器）。
// clientId 每次页面加载稳定（长轮询建立的 client 记录是 ack 的 panel / projectSwitched 的来源）。

import { command } from './api'
import type {
  NavigateAckInput,
  NavigateError,
  NavigateInput,
  NavigateResult,
  NavigationClientInput,
  NavigationIntent,
  NavigationNextResult,
} from '../src/host/alflow-workbench'

/**
 * Host 长轮询挂起时长。这条长轮询在客户端入口层无条件常驻，走 /api；
 * DSH Desktop 安装官方更新前的 update-tasks lock 以 10s 为上限排空全部在途 /api 请求，
 * 本值必须远小于 10s（否则排空必然超时，官方更新报 `task inspection timed out` 永远装不上）。
 * 取 5s，与 Host 侧 DEFAULT_NEXT_WAIT_MS / MAX_NEXT_WAIT_MS = 5000 对齐。
 */
export const NAVIGATION_NEXT_WAIT_MS = 5_000
/** 长轮询 / 导航命令网络失败后的重试间隔。 */
export const NAVIGATION_RETRY_MS = 1_000
/** Host 导航意图 TTL 30s：客户端去重 / 暂存表留 60s（一倍余量）后清理。 */
export const NAVIGATION_DEDUPE_MS = 60_000
/** agent 来源提示的展示时长（3s 自动消失）。 */
export const NAVIGATION_NOTICE_MS = 3_000
/** 看板卡片 / 收件箱事件高亮时长。 */
export const NAVIGATION_HIGHLIGHT_MS = 2_000

export type NavigationShell = 'sidebar' | 'workbench'
export type NavigationSourceKind = 'ui' | 'agent'

/**
 * #15 第 2 轮定稿：NavigateResult 两条路径都带 projectId / workspaceId，ack.warnings 透传 warnings。
 * 这些字段全部可选读取（旧 Host 缺失时回退当前项目 / 无警告）。
 */
export type ScopedNavigateResult = NavigateResult

export interface NavigationScopeFields {
  projectId?: string
  workspaceId?: string
  warnings?: string[]
}

/** 面板的应用计划（纯数据）：由 planNavigation(intent, ctx) 产出。 */
export interface NavigationPlan {
  navId: string
  action: string
  source: NavigationSourceKind
  tab: 'board' | 'inbox'
  /** undefined = 保持当前详情；'' = 关闭详情；其它 = 打开这个任务。 */
  ticketId?: string
  detail?: boolean
  roundToExpand?: { node: string; round: number }
  document?: { href: string; title?: string; openedAs?: string }
  highlightTicketId?: string
  highlightEventId?: string
  boardView?: 'kanban' | 'list'
  projectId?: string
  workspaceId?: string
  /** agent 来源的轻提示（3s 自动消失）；UI 入口没有这一条。 */
  notice?: string
}

export interface NavigationPlanContext {
  /** 当前面板项目 id：UI 路径 F1 字段缺失时回退当前项目（不触发切换）。 */
  projectId?: string
}

/** 把 Intent 翻译成面板要做的状态变化（纯函数，无副作用，可表驱动测试）。 */
export function planNavigation(
  intent: NavigationIntent,
  context: NavigationPlanContext = {},
): NavigationPlan {
  const view = intent.view
  const plan: NavigationPlan = {
    navId: intent.navId,
    action: intent.action,
    source: intent.source,
    tab: view.tab === 'inbox' ? 'inbox' : 'board',
  }
  const projectId = intent.projectId ?? (intent.source === 'ui' ? context.projectId : undefined)
  if (projectId) plan.projectId = projectId
  if (intent.workspaceId) plan.workspaceId = intent.workspaceId

  if (intent.action === 'open_board') {
    // 「打开看板」= 列表态；带 detail 的意图才占详情。
    plan.ticketId = ''
    if (view.boardView) plan.boardView = view.boardView
    if (view.highlightTicket) plan.highlightTicketId = view.highlightTicket
  } else if (intent.action === 'open_inbox') {
    if (view.event?.id) plan.highlightEventId = view.event.id
  } else if (intent.action === 'open_ticket') {
    if (intent.ticket?.id) plan.ticketId = intent.ticket.id
    plan.detail = true
  } else if (intent.action === 'open_round') {
    if (intent.ticket?.id) plan.ticketId = intent.ticket.id
    plan.detail = true
    if (view.round) plan.roundToExpand = { node: view.round.node, round: view.round.round }
  } else if (intent.action === 'open_document') {
    if (intent.ticket?.id) plan.ticketId = intent.ticket.id
    plan.detail = true
    if (view.document) {
      plan.document = {
        href: view.document.href,
        ...(view.document.title ? { title: view.document.title } : {}),
        ...(view.document.openedAs ? { openedAs: view.document.openedAs } : {}),
      }
    }
  }

  if (intent.source === 'agent') plan.notice = agentNavigationNotice(intent)
  return plan
}

/** 同 applyNavigation 的别名：applyNavigation = planNavigation + commitNavigation。 */
export function applyNavigation(
  intent: NavigationIntent,
  context: NavigationPlanContext = {},
): NavigationPlan {
  return planNavigation(intent, context)
}

/** agent 来源应用后的轻提示（3s 自动消失）。 */
export function agentNavigationNotice(intent: NavigationIntent): string {
  const number = intent.ticket?.number
  switch (intent.action) {
    case 'open_ticket':
      return number !== undefined ? `值班 bot 已打开 #${number}` : '值班 bot 已打开任务'
    case 'open_round':
      return number !== undefined
        ? `值班 bot 已打开 #${number} · 第 ${intent.view.round?.round ?? '?'} 轮`
        : '值班 bot 已打开执行记录'
    case 'open_document':
      return `值班 bot 已打开文档「${intent.view.document?.title ?? intent.view.document?.href ?? ''}」`
    case 'open_board':
      return '值班 bot 已打开看板'
    case 'open_inbox':
      return '值班 bot 已打开收件箱'
    default:
      return '值班 bot 已更新页面'
  }
}

/** 面板提供的一组状态写入函数（setTab / setOpenTicket / setFolded / openHref / 高亮 ...）。 */
export interface NavigationCommitDeps {
  setTab(tab: 'board' | 'inbox'): void
  /** 打开任务详情 + 受守卫的「切到任务主会话」。 */
  openTicketDetail(ticketId: string): void
  closeTicketDetail(): void
  expandRound(round: { node: string; round: number }, ticketId?: string): void
  openDocument(document: { href: string; ticketId: string }): void
  highlightTicket?(ticketId: string): void
  highlightEvent?(eventId: string): void
  setBoardView?(view: 'kanban' | 'list'): void
  chooseProject?(projectId: string): void
  notice?(text: string, ttlMs?: number): void
}

/** 把 plan 提交到面板：唯一会 setTab / setOpenTicket / setFolded(经面板) 的入口。 */
export function commitNavigation(plan: NavigationPlan, deps: NavigationCommitDeps): void {
  if (plan.projectId) deps.chooseProject?.(plan.projectId)
  deps.setTab(plan.tab)
  if (plan.ticketId === '') deps.closeTicketDetail()
  else if (plan.ticketId) deps.openTicketDetail(plan.ticketId)
  if (plan.roundToExpand) deps.expandRound(plan.roundToExpand, plan.ticketId)
  if (plan.document) deps.openDocument({ href: plan.document.href, ticketId: plan.ticketId ?? '' })
  if (plan.highlightTicketId) deps.highlightTicket?.(plan.highlightTicketId)
  if (plan.highlightEventId) deps.highlightEvent?.(plan.highlightEventId)
  if (plan.boardView) deps.setBoardView?.(plan.boardView)
  if (plan.notice) deps.notice?.(plan.notice, NAVIGATION_NOTICE_MS)
}

/** 只有目标项目与当前项目不同才切换：同项目导航不重复写偏好 / 不清 explicitProjectId（#16 复审 F5）。 */
export function navigationProjectSwitches(projectId: string | undefined, currentProjectId: string | undefined): boolean {
  return Boolean(projectId && projectId !== currentProjectId)
}

export interface CommitNavigationTargetOptions {
  deps(): NavigationCommitDeps
  state(): NavigationTargetState
  /** 每次 apply 前清空；commit 过程中同步推入的 warnings 立即作为 ack.warnings 返回。 */
  warnings: { current: string[] }
  notice?(text: string, ttlMs?: number): void
}

/**
 * 面板的 NavigationTarget（#16 复审 F1）：apply 只做同步的状态提交并立刻快照 warnings。
 * 「跨项目等 state 到了再补切会话」必须由调用方 effect 后台做 —— 绝不能等在这里：
 * Host 的 1.5s 改投窗口 / 5s 总预算要求视图切换后立即 ack。
 */
export function createCommitNavigationTarget(options: CommitNavigationTargetOptions): NavigationTarget {
  return {
    apply(plan) {
      options.warnings.current = []
      commitNavigation(plan, options.deps())
      return options.warnings.current.slice()
    },
    state: options.state,
    notice: options.notice,
  }
}

// ───────────────────────── 传输层：NavigationSource ─────────────────────────

export interface NavigationSource {
  /** ui.navigate.next 长轮询（signal 用于 dispose / 状态变化时中断）。 */
  next(input: NavigationClientInput, signal?: AbortSignal): Promise<NavigationNextResult>
  /** ui.navigate.ack（幂等）。 */
  ack(input: NavigateAckInput): Promise<NavigateResult>
  /** UI 路径的 ui.navigate：source:'ui' 与 clientId 由 source 注入。 */
  navigate(input: NavigateInput): Promise<NavigateResult>
}

export interface CommandOptions {
  signal?: AbortSignal
}

/** 基于 /api/alflow/command 的默认传输实现（长轮询）。 */
export function createCommandNavigationSource(clientId: string): NavigationSource {
  return {
    async next(input, signal) {
      const response = await command<NavigationNextResult>(
        { op: 'ui.navigate.next', input },
        signal ? { signal } : undefined,
      )
      if (!response.ok || !response.result) throw new Error(response.error?.message || '读取导航意图失败。')
      return response.result
    },
    async ack(input) {
      const response = await command<NavigateResult>({ op: 'ui.navigate.ack', input })
      if (!response.ok || !response.result) throw new Error(response.error?.message || '确认导航失败。')
      return response.result
    },
    async navigate(input) {
      const response = await command<NavigateResult>({
        op: 'ui.navigate',
        input: { ...input, source: 'ui', clientId },
      })
      if (!response.ok || !response.result) throw new Error(response.error?.message || '页面导航失败。')
      return response.result
    },
  }
}

// ───────────────────────── 运行时：poller + 统一应用器 ─────────────────────────

export interface NavigationTargetState {
  projectId?: string
  workspaceId?: string
}

export interface NavigationTarget {
  /** 把 plan 写到面板状态（React setState / 副作用）；返回部分应用说明（ack.warnings，如跳过的会话切换）。 */
  apply(plan: NavigationPlan): void | string[] | Promise<void | string[]>
  /** 面板当前所在项目 / 工作区（长轮询上报 + UI 路径跨项目守卫）。 */
  state(): NavigationTargetState
  /** 失败 / 来源提示，复用面板现有 notice。 */
  notice?(text: string, ttlMs?: number): void
}

export interface NavigationRuntimeOptions {
  source: NavigationSource
  clientId: string
  shell: NavigationShell | (() => NavigationShell)
  /** sidebar 壳：面板未挂载 / 需要跨工作区时 openTab 并把 navId 交给面板。 */
  openTab?: (intent: NavigationIntent) => void | Promise<void>
  waitMs?: number
  retryMs?: number
  /** 去重 / 暂存表的保留时长（默认 NAVIGATION_DEDUPE_MS = 60s）。 */
  dedupeMs?: number
  isVisible?: () => boolean
  isFocused?: () => boolean
  warn?: (...args: unknown[]) => void
  /** 是否挂 window/document 的焦点 / 可见性监听（node 测试环境没有 window）。 */
  watchPageEvents?: boolean
}

export interface NavigationRuntime {
  readonly clientId: string
  start(): () => void
  isRunning(): boolean
  stop(): void
  setTarget(target: NavigationTarget | null): () => void
  takePending(navId: string): NavigationIntent | undefined
  applyIntent(intent: NavigationIntent): Promise<NavigateResult | undefined>
  navigateFromUi(input: NavigateInput): Promise<NavigateResult | undefined>
  /** 任务引用 / alflow:// 链接入口：允许跨项目，走 tab params 接力（与 agent 导航同一条应用器）。 */
  navigateFromReference(input: NavigateInput): Promise<NavigateResult | undefined>
  stateChanged(): void
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/** DSH sessions.retain 的未知会话错误（uiWorkspace.openSession 同一个调用栈）。 */
export function isUnknownSessionError(error: unknown): boolean {
  return /unknown session/i.test(messageOf(error))
}

export type TicketSessionSwitchResult = 'shown' | 'session_archived' | 'session_not_found' | 'failed'

/**
 * 切到任务主会话的共用守卫（panel 的 selectTicket 提交侧 + detail 的继续节点）：
 * - 归档会话：不调 openSession（DSH 会退出工作台），详情照常打开，notice 说明；
 * - sessions.retain: unknown session：catch 并 notice「不存在，未切换会话」。
 */
export function showTicketSessionGuarded(
  service: { showSession(sessionId: string): unknown; archivedSessionIds?(): string[] },
  ticketNumber: number,
  home: string,
  notice: (text: string) => void,
): TicketSessionSwitchResult {
  let archived = false
  try {
    archived = service.archivedSessionIds?.().includes(home) === true
  } catch {
    archived = false
  }
  if (archived) {
    notice(`任务 #${ticketNumber} 绑定的主会话已归档，未切换会话`)
    return 'session_archived'
  }
  try {
    const pending = service.showSession(home) as unknown
    if (pending && typeof (pending as Promise<unknown>).then === 'function') {
      void (pending as Promise<unknown>).catch((error) => {
        if (isUnknownSessionError(error)) notice(`任务 #${ticketNumber} 绑定的主会话不存在，未切换会话`)
        else notice(`切换到任务主会话失败：${error instanceof Error ? error.message : String(error)}`)
      })
    }
    return 'shown'
  } catch (error) {
    if (isUnknownSessionError(error)) {
      notice(`任务 #${ticketNumber} 绑定的主会话不存在，未切换会话`)
      return 'session_not_found'
    }
    notice(`切换到任务主会话失败：${error instanceof Error ? error.message : String(error)}`)
    return 'failed'
  }
}

export function navigationErrorText(error: NavigateError | undefined): string {
  if (!error) return '页面导航失败。'
  return error.hint ? `${error.message}（${error.hint}）` : error.message
}

export function navigationIntentFromResult(result: ScopedNavigateResult): NavigationIntent {
  const view = result.view ?? { tab: 'board' as const }
  return {
    navId: result.navId,
    action: result.action as NavigationIntent['action'],
    source: result.source,
    view,
    ...(result.ticket ? { ticket: result.ticket } : {}),
    ...(result.projectId ? { projectId: result.projectId } : {}),
    ...(result.workspaceId ? { workspaceId: result.workspaceId } : {}),
  }
}

export function createNavigationRuntime(options: NavigationRuntimeOptions): NavigationRuntime {
  const warn = options.warn ?? ((...args: unknown[]) => console.warn(...args))
  const waitMs = options.waitMs ?? NAVIGATION_NEXT_WAIT_MS
  const retryMs = options.retryMs ?? NAVIGATION_RETRY_MS
  const dedupeMs = options.dedupeMs ?? NAVIGATION_DEDUPE_MS

  let target: NavigationTarget | null = null
  let running = false
  let disposed = false
  let abortController: AbortController | null = null
  let pageCleanup: (() => void) | undefined

  const pending = new Map<string, { intent: NavigationIntent; at: number }>()
  const committed = new Map<string, number>()
  const inFlight = new Map<string, Promise<NavigateResult | undefined>>()
  const queuedNotices: string[] = []

  const notify = (text: string, ttlMs?: number) => {
    if (!text) return
    if (target?.notice) {
      if (ttlMs === undefined) target.notice(text)
      else target.notice(text, ttlMs)
    } else if (queuedNotices.length < 8) queuedNotices.push(text)
  }
  const notifyError = (error: NavigateError | undefined) => notify(navigationErrorText(error))

  const readVisible = () => {
    if (options.isVisible) return options.isVisible()
    if (typeof document === 'undefined') return true
    return document.visibilityState !== 'hidden'
  }
  const readFocused = () => {
    if (options.isFocused) return options.isFocused()
    if (typeof document === 'undefined') return true
    return typeof document.hasFocus === 'function' ? document.hasFocus() : true
  }
  const shell = () => (typeof options.shell === 'function' ? options.shell() : options.shell)

  const clientInput = (): NavigationClientInput => {
    const state = target?.state() ?? {}
    return {
      clientId: options.clientId,
      visible: readVisible(),
      focused: readFocused(),
      panelMounted: target !== null,
      shell: shell(),
      ...(state.projectId ? { projectId: state.projectId } : {}),
      ...(state.workspaceId ? { workspaceId: state.workspaceId } : {}),
      waitMs,
    }
  }

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

  /** 清掉过期（>dedupeMs，默认 60s）的去重 / 暂存记录，避免两表随导航次数永久增长（#16 复审 F7）。 */
  function pruneStaleNavigation(now = Date.now()): void {
    for (const [navId, at] of committed) if (now - at > dedupeMs) committed.delete(navId)
    for (const [navId, row] of pending) if (now - row.at > dedupeMs) pending.delete(navId)
  }

  async function ackAgain(navId: string): Promise<NavigateResult | undefined> {
    try {
      return await options.source.ack({ navId, ok: true, clientId: options.clientId })
    } catch (error) {
      warn('[alflow-workbench] 导航重复 ack 失败：', error)
      return undefined
    }
  }

  async function failIntent(intent: NavigationIntent, message: string): Promise<NavigateResult | undefined> {
    notify(message)
    try {
      return await options.source.ack({
        navId: intent.navId,
        ok: false,
        error: message,
        clientId: options.clientId,
      })
    } catch (error) {
      warn('[alflow-workbench] 导航失败 ack 也未送达：', error)
      return undefined
    }
  }

  /** 面板当前状态是否已经支持直接 apply（同项目、同工作区）；否则要 tab params 接力。 */
  function needsTabRelay(intent: NavigationIntent, state: NavigationTargetState): boolean {
    if (intent.projectId && state.projectId && intent.projectId !== state.projectId) return true
    if (intent.workspaceId && state.workspaceId && intent.workspaceId !== state.workspaceId) return true
    return false
  }

  /**
   * UI 路径只按 projectId 判断接力（跨项目已被守卫拦下）：
   * 同项目时 workspaceId 差异不触发改切标签，保持旧行为「就地打开详情」（#16 复审 F4）。
   */
  function needsUiTabRelay(intent: NavigationIntent, state: NavigationTargetState): boolean {
    return Boolean(intent.projectId && state.projectId && intent.projectId !== state.projectId)
  }

  async function relay(intent: NavigationIntent): Promise<void> {
    pending.set(intent.navId, { intent, at: Date.now() })
    if (!options.openTab) {
      await failIntent(intent, '当前 DSH 壳没有可用的 AlFlow 标签，无法打开导航目标。')
      return
    }
    try {
      await options.openTab(intent)
    } catch (error) {
      pending.delete(intent.navId)
      await failIntent(intent, `打开 AlFlow 标签失败：${messageOf(error)}`)
    }
  }

  /** agent 长轮询拿到的意图：面板已挂载且同项目 → 直接 apply；否则 openTab 把 navId 交给面板。 */
  async function handleAgentIntent(intent: NavigationIntent): Promise<void> {
    pruneStaleNavigation()
    if (inFlight.has(intent.navId)) return
    if (committed.has(intent.navId)) {
      await ackAgain(intent.navId)
      return
    }
    const state = target?.state() ?? {}
    if (target && !needsTabRelay(intent, state)) {
      await applyIntent(intent)
      return
    }
    await relay(intent)
  }

  async function doApply(intent: NavigationIntent): Promise<NavigateResult | undefined> {
    if (committed.has(intent.navId)) return ackAgain(intent.navId)
    const current = target
    if (!current) return undefined
    const plan = planNavigation(intent, { projectId: current.state().projectId })
    let warnings: string[] | undefined
    try {
      const applied = await current.apply(plan)
      if (Array.isArray(applied) && applied.length > 0) warnings = applied
    } catch (error) {
      warn('[alflow-workbench] 应用导航失败：', error)
      const message = messageOf(error) || '客户端应用导航失败。'
      notify(`导航失败：${message}`)
      try {
        const failedResult = await options.source.ack({
          navId: intent.navId,
          ok: false,
          error: message,
          clientId: options.clientId,
        })
        notifyError(failedResult.error)
        return failedResult
      } catch (ackError) {
        warn('[alflow-workbench] 导航失败 ack 也未送达：', ackError)
        return undefined
      }
    }
    committed.set(intent.navId, Date.now())
    pending.delete(intent.navId)
    let ackResult: NavigateResult
    try {
      ackResult = await options.source.ack({
        navId: intent.navId,
        ok: true,
        clientId: options.clientId,
        ...(warnings ? { warnings } : {}),
      })
    } catch (error) {
      // 已应用但确认没送达：Host 会按超时结算；同 navId 的重复投递只再 ack，不会重复 apply。
      warn('[alflow-workbench] 导航确认失败：', error)
      notify('导航已应用，但确认未送达；如果状态没有更新，请重试。')
      return undefined
    }
    if (!ackResult.ok) notifyError(ackResult.error)
    return ackResult
  }

  function applyIntent(intent: NavigationIntent): Promise<NavigateResult | undefined> {
    const running = inFlight.get(intent.navId)
    if (running) return running
    const promise = doApply(intent).finally(() => {
      inFlight.delete(intent.navId)
    })
    inFlight.set(intent.navId, promise)
    return promise
  }

  async function navigateFromUi(input: NavigateInput): Promise<NavigateResult | undefined> {
    let result: ScopedNavigateResult
    try {
      result = (await options.source.navigate(input)) as ScopedNavigateResult
    } catch (error) {
      notify(`页面导航失败：${messageOf(error)}`)
      return undefined
    }
    if (!result.ok) {
      notifyError(result.error)
      return result
    }
    const current = target?.state()
    const targetProjectId = result.projectId ?? result.ticket?.projectId
    if (current?.projectId && targetProjectId && targetProjectId !== current.projectId) {
      // 现有 UI 入口的跨项目守卫：不自动切项目，保留原提示文案。
      const number = result.ticket?.number ?? ''
      const name = result.ticket?.projectName ?? ''
      notify(`任务 #${number} 在项目「${name}」里，请切到它所在的工作区`)
      try {
        await options.source.ack({
          navId: result.navId,
          ok: false,
          error: 'UI 跨项目导航需要先切到对应工作区。',
          clientId: options.clientId,
        })
      } catch (error) {
        warn('[alflow-workbench] 跨项目导航 ack 失败：', error)
      }
      return result
    }
    if (result.warnings?.length) warn('[alflow-workbench] 导航提示：', result.warnings)
    const intent = navigationIntentFromResult(result)
    const state = target?.state() ?? {}
    if (target && !needsUiTabRelay(intent, state)) return await applyIntent(intent)
    await relay(intent)
    return result
  }

  /**
   * #164 任务引用 / alflow:// 链接入口：与 navigateFromUi 共用 host 解析与统一应用器，
   * 但允许跨项目（不弹「请切到它所在的工作区」），通过 tab params 接力切到目标项目。
   * 这样在会话里点 #161 能直接打开别的项目里的同号任务。
   */
  async function navigateFromReference(input: NavigateInput): Promise<NavigateResult | undefined> {
    let result: ScopedNavigateResult
    try {
      result = (await options.source.navigate(input)) as ScopedNavigateResult
    } catch (error) {
      notify(`页面导航失败：${messageOf(error)}`)
      return undefined
    }
    if (!result.ok) {
      notifyError(result.error)
      return result
    }
    if (result.warnings?.length) warn('[alflow-workbench] 导航提示：', result.warnings)
    const intent = navigationIntentFromResult(result)
    const state = target?.state() ?? {}
    if (target && !needsTabRelay(intent, state)) return await applyIntent(intent)
    await relay(intent)
    return result
  }

  function stateChanged(): void {
    if (disposed) return
    abortController?.abort()
  }

  async function loop(): Promise<void> {
    while (!disposed) {
      pruneStaleNavigation()
      const controller = new AbortController()
      abortController = controller
      let result: NavigationNextResult
      try {
        result = await options.source.next(clientInput(), controller.signal)
      } catch (error) {
        if (disposed) break
        if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) continue
        warn('[alflow-workbench] 导航长轮询失败，1s 后重试：', error)
        await sleep(retryMs)
        continue
      } finally {
        if (abortController === controller) abortController = null
      }
      if (disposed) break
      if (!result.ok) {
        warn('[alflow-workbench] 导航长轮询失败，1s 后重试：', result.error)
        await sleep(retryMs)
        continue
      }
      if (!result.intent) continue
      try {
        await handleAgentIntent(result.intent)
      } catch (error) {
        warn('[alflow-workbench] 处理导航意图失败：', error)
      }
    }
  }

  function start(): () => void {
    if (running) return stop
    disposed = false
    running = true
    if (options.watchPageEvents !== false && typeof window !== 'undefined' && typeof document !== 'undefined') {
      const onPageChange = () => stateChanged()
      window.addEventListener('focus', onPageChange)
      window.addEventListener('blur', onPageChange)
      document.addEventListener('visibilitychange', onPageChange)
      pageCleanup = () => {
        window.removeEventListener('focus', onPageChange)
        window.removeEventListener('blur', onPageChange)
        document.removeEventListener('visibilitychange', onPageChange)
      }
    }
    void loop()
    return stop
  }

  function stop(): void {
    disposed = true
    running = false
    pageCleanup?.()
    pageCleanup = undefined
    abortController?.abort()
    abortController = null
  }

  function setTarget(next: NavigationTarget | null): () => void {
    target = next
    if (next) {
      while (queuedNotices.length) next.notice?.(queuedNotices.shift()!)
    }
    stateChanged()
    return () => {
      if (target === next) {
        target = null
        stateChanged()
      }
    }
  }

  return {
    clientId: options.clientId,
    start,
    isRunning: () => running,
    stop,
    setTarget,
    takePending: (navId: string) => pending.get(navId)?.intent,
    applyIntent,
    navigateFromUi,
    navigateFromReference,
    stateChanged,
  }
}

// ───────────────────────── 页面级单例（入口层安装，面板消费） ─────────────────────────

let activeRuntime: NavigationRuntime | undefined
let pageClientId: string | undefined

/** 每次页面加载随机生成一次、之后稳定的 clientId。 */
export function pageNavigationClientId(): string {
  if (pageClientId) return pageClientId
  try {
    const id = globalThis.crypto?.randomUUID?.()
    if (id) {
      pageClientId = id
      return id
    }
  } catch {
    // 回退到时间 + 随机数。
  }
  pageClientId = `client_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`
  return pageClientId
}

export function setNavigationRuntime(runtime: NavigationRuntime | undefined): void {
  activeRuntime = runtime
}

export function getNavigationRuntime(): NavigationRuntime | undefined {
  return activeRuntime
}

/** UI 入口发起导航（入口层 / 面板都调用这一个函数）。 */
export function navigateFromUi(input: NavigateInput): Promise<NavigateResult | undefined> {
  const runtime = activeRuntime
  if (!runtime) {
    console.warn('[alflow-workbench] 导航运行时尚未启动，无法导航。')
    return Promise.resolve(undefined)
  }
  return runtime.navigateFromUi(input)
}

/** #164 任务引用 / alflow:// 链接入口（允许跨项目，tab params 接力）。 */
export function navigateFromReference(input: NavigateInput): Promise<NavigateResult | undefined> {
  const runtime = activeRuntime
  if (!runtime) {
    console.warn('[alflow-workbench] 导航运行时尚未启动，无法导航。')
    return Promise.resolve(undefined)
  }
  return runtime.navigateFromReference(input)
}

/** 面板挂载时注册应用目标（返回反注册函数，供 useEffect 清理）。 */
export function registerNavigationTarget(target: NavigationTarget): () => void {
  const runtime = activeRuntime
  if (!runtime) return () => {}
  return runtime.setTarget(target)
}

/** 面板读取 tab params.nav 指向的暂存意图（不删除，重复读同一 navId 返回同一 intent）。 */
export function takePendingNavigation(navId: string): NavigationIntent | undefined {
  return activeRuntime?.takePending(navId)
}

// ───────────────────────── tab params 辅助（导航接力） ─────────────────────────

export interface NavigationWorkspaceRow {
  workspaceId: string
  title?: string
  path?: string
  sessionIds?: readonly string[]
}

/** 供 sidebarRight.openTab：带目标工作区 / 项目 / navId 的标签导航参数。 */
export function navigationTabParams(
  intent: NavigationIntent,
  rows: readonly NavigationWorkspaceRow[] = [],
): Record<string, unknown> {
  if (intent.workspaceId) {
    const row = rows.find((item) => item.workspaceId === intent.workspaceId)
    return {
      workspaceId: intent.workspaceId,
      workspaceTitle: row?.title || row?.path || intent.workspaceId,
      workspacePath: row?.path ?? '',
      ...(intent.projectId ? { projectId: intent.projectId } : {}),
      nav: intent.navId,
    }
  }
  return {
    ...(intent.projectId ? { projectId: intent.projectId } : {}),
    nav: intent.navId,
  }
}

export function navigationNavIdFromTabParams(params: unknown): string | undefined {
  if (!params || typeof params !== 'object') return undefined
  const raw = (params as Record<string, unknown>).nav
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

export function navigationProjectIdFromTabParams(params: unknown): string | undefined {
  if (!params || typeof params !== 'object') return undefined
  const raw = (params as Record<string, unknown>).projectId
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}
