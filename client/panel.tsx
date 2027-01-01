// 工作台面板，三层信息架构：
// ① 头部：项目切换 / ⌘K 搜索 / 「更多」（新建项目、导入导出、快照等低频操作收进菜单）
// ② 工具栏：建票（主操作）；tab：看板 / 流程 / 角色 / 环境 / 收件箱 / 自动化等；点任务进全屏详情（← 返回看板）
// ③ 内容区：看板 + 详情抽屉；项目环境配置独立成 tab，不再挤在看板上方。
import { useEffect, useMemo, useRef, useState } from 'react'
import type { InboxEvent, LiveNode, Project, RuntimeView, Ticket, TicketExecutionStatus, WorkflowDef } from './api'
import type { ProjectTypeDef, RoleDef } from '../src/roles/registry'
import { columnLabel, command, fetchRuntime, fetchState, hasRunningNode, hostFailureInfo, readJsonResponse, remainingSteps, resolveFlowTemplateId, searchTickets, type HostFailureInfo, type StateResponse } from './api'
import { loadFailureCopy, workbenchLoadPhase } from './load-state'
import { SkipRemainingDialog } from './skip-dialog'
import { Kanban } from './kanban'
import { Detail } from './detail'
import { WorkflowEditor } from './editor'
import { ProjectWorkflowsSection, TemplateRegisterChecks, projectWorkflowsInput, type TemplateRegisterChoice } from './flow-templates'
import { RolesPanel } from './roles'
import { InboxPanel } from './inbox'
import { userTodosFrom, unreadCount as countUnreadTodos } from './user-inbox'
import { AutomationPanel } from './automation'
import { DiskPanel } from './disk'
import { EnvTemplatePanel } from './env'
import { DeliveryConfigPanel } from './delivery'
import {
  startTaskSession as startTask,
  shortSessionIdForUi,
  workflowAiSeedTextForProject,
  type WorkbenchService,
  type WorkspaceInfo,
  type WorkflowAiMode,
} from './platform'
import { SparkIcon } from './workflow-empty'
import { availableWorkflowIds, ticketBarCopy, workflowReady } from './workflow-scope'
import { openHref } from './open'
import { TicketRefHandlersContext, type TicketRefHandlers } from './ticket-ref-context'
import { clearWorkbenchPanelDirectory, getTicketDirectorySnapshot, publishWorkbenchState } from './ticket-directory'
import { openInboxReference, openProjectReference, openTicketReference } from './ticket-actions'
import { resolveTicketRefCandidates } from './ticket-refs'
import { WORKBENCH_VARIANT } from '../src/variant'
import {
  NAVIGATION_HIGHLIGHT_MS,
  NAVIGATION_NOTICE_MS,
  createCommitNavigationTarget,
  getNavigationRuntime,
  navigationProjectSwitches,
  navigateFromUi,
  registerNavigationTarget,
  showTicketSessionGuarded,
  takePendingNavigation,
  type NavigationCommitDeps,
} from './navigation'
import type { NavigationIntent } from '../src/host/alflow-workbench'
import { ModelPickerDialog, type ModelPick } from './model-picker'
import { useEnterSubmit } from './enter-submit'
import { loadOpenTicket, saveOpenTicket } from './open-ticket-state'
import { UpdateStatusBar } from './update-status'
import type { WorkspacePanelAction } from './workspace-menu'

/** 未绑定工作区的项目不能匹配成“当前工作区项目”；否则未分组会话会误展示第一个同步项目。 */
export function workspaceProjectsFor(
  projects: readonly Project[],
  workspaceId: string | undefined,
): Project[] {
  if (!workspaceId) return []
  return projects.filter((project) => !project.archived && project.workspaceId === workspaceId)
}

/**
 * 一个工作区允许绑定多个项目。优先恢复用户上次选择，其次跟随当前任务 / 会话，
 * 再从精确仓库路径、标题和列表顺序中选默认值；任何分支都不修改绑定关系。
 */
export function pickWorkspaceProject(
  projects: readonly Project[],
  workspaceId: string | undefined,
  options: {
    preferredId?: string
    openTicketProjectId?: string
    currentSessionId?: string
    workspacePath?: string
    workspaceTitle?: string
  } = {},
): Project | undefined {
  const candidates = workspaceProjectsFor(projects, workspaceId)
  if (!candidates.length) return undefined
  const byId = (id: string | undefined) => id ? candidates.find((project) => project.id === id) : undefined
  const preferred = byId(options.preferredId)
  if (preferred) return preferred
  const byTicket = byId(options.openTicketProjectId)
  if (byTicket) return byTicket
  const norm = (value: string | undefined) => (value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const byPath = options.workspacePath
    ? candidates.find((project) => !!project.repoPath && norm(project.repoPath) === norm(options.workspacePath))
    : undefined
  if (byPath) return byPath
  const byTitle = options.workspaceTitle
    ? candidates.find((project) => project.name.trim() === options.workspaceTitle!.trim())
    : undefined
  return byTitle ?? candidates[0]
}

/** 环境页草稿的唯一事实源：每次都从本地库里的 Project 字段派生。 */
export function environmentDraftsFromProject(
  project?: Pick<Project, 'setupCommands' | 'repoPath' | 'worktreesRoot' | 'baseBranch'>,
): { setup: string; repoPath: string; worktreesRoot: string; baseBranch: string } {
  return {
    setup: (project?.setupCommands ?? []).join('\n'),
    repoPath: project?.repoPath ?? '',
    worktreesRoot: project?.worktreesRoot ?? '',
    baseBranch: project?.baseBranch ?? '',
  }
}

export interface PanelProps {
  service?: WorkbenchService
  entry?: unknown
  active?: boolean
  /**
   * 右侧边栏标签从某个工作区菜单打开时，面板固定展示这个工作区。
   * 普通工作台不传，继续跟随当前会话所在工作区。
   */
  workspaceOverride?: WorkspaceInfo
  initialWorkspaceAction?: WorkspacePanelAction
  /** #16：tab params.nav 指向的待应用导航意图（面板挂载后消费）。 */
  initialNavId?: string
  /** #16：tab params.projectId（显式项目参数；跨项目 / 未绑定工作区的项目也认）。 */
  initialProjectId?: string
}

/** store.backup / listBackups 的清单（M12-A）。 */
interface SnapshotManifest {
  id: string
  createdAt: number
  revision: number
  tickets: number
  projects: number
  label?: string
}

export const WORKBENCH_TABS = [
  { id: 'board', label: '看板' },
  { id: 'flow', label: '流程' },
  { id: 'roles', label: '角色' },
  { id: 'env', label: '环境' },
  { id: 'inbox', label: '收件箱' },
  { id: 'automation', label: '自动化' },
] as const
type Tab = (typeof WORKBENCH_TABS)[number]['id']

/** 初始页签：默认看板。 */
function initialTabFor(action: WorkspacePanelAction | undefined): Tab {
  return 'board'
}

function initialBindingModeFor(action: WorkspacePanelAction | undefined): boolean {
  return false
}

const btn: React.CSSProperties = { padding: '5px 10px', fontSize: 13, lineHeight: '20px', borderRadius: 8, whiteSpace: 'nowrap', cursor: 'pointer' }
const ghostBtn: React.CSSProperties = { ...btn, background: 'transparent', border: '1px solid var(--af-border-soft)' }
const primaryBtn: React.CSSProperties = { ...btn, background: 'var(--af-accent)', color: '#fff', border: '1px solid var(--af-accent)', fontWeight: 600 }
/** #161：AI 设计流程的主 CTA（新增组件走 accent-strong / on-accent，保证对比度）。 */
const aiCta: React.CSSProperties = { ...btn, background: 'var(--af-accent-strong)', color: 'var(--af-on-accent)', border: '1px solid var(--af-accent-strong)', fontWeight: 650, display: 'inline-flex', alignItems: 'center', gap: 6 }
const input: React.CSSProperties = { padding: '5px 10px', fontSize: 13, lineHeight: '20px', borderRadius: 8, boxSizing: 'border-box' }
const select: React.CSSProperties = { padding: '5px 8px', fontSize: 13, lineHeight: '20px', borderRadius: 8 }
const mono = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }

/** #161：零流程建票的设计会话状态（不持久化草稿；只在当前页面生命周期内保存，供失败重试）。 */
interface TicketDesignRun {
  phase: 'designing' | 'failed'
  title: string
  role: string
  startedAt: number
  /** 发起设计前的任务 id 快照：新建任务出现即视为成功（避免把旧票当新票）。 */
  baselineIds: string[]
  sessionId?: string
  error?: string
}

/** `ticket.create` 在项目还没有可用流程时的非错误指引（#161 F6.1）；面板据此进入设计会话。 */
type CreateTicketResult = Ticket & {
  created?: boolean
  status?: string
  nextAction?: { instruction?: string }
}

/** #161 零流程建票的进行中 / 失败态样式（主行只留状态与动作；技术细节在 hover / 会话里）。 */
const DESIGN_CSS = `
.af-design-spinner{flex:none;width:16px;height:16px;border:2px solid var(--af-accent-soft);border-top-color:var(--af-accent-strong);border-radius:50%;animation:afDesignSpin 1s linear infinite}
.af-design-progress{height:2px;border-radius:99px;background:var(--af-border-soft);overflow:hidden;position:relative}
.af-design-progress::after{content:"";position:absolute;top:0;bottom:0;left:0;width:38%;border-radius:99px;background:var(--af-accent);animation:afDesignLine 1.45s ease-in-out infinite}
.af-design-skeleton{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;flex:1;min-height:230px;align-content:start}
.af-design-skel-col{border:1px solid var(--af-border-soft);border-radius:10px;background:var(--af-canvas);padding:10px;display:flex;flex-direction:column;gap:10px;min-height:150px}
.af-design-skel-title{display:block;width:52%;height:10px;border-radius:6px;background:var(--af-border-soft);animation:afDesignPulse 1.5s ease-in-out infinite}
.af-design-skel-card{display:block;height:68px;border:1px solid var(--af-border-soft);border-radius:8px;background:var(--af-surface);animation:afDesignPulse 1.5s ease-in-out infinite}
@keyframes afDesignSpin{to{transform:rotate(360deg)}}
@keyframes afDesignLine{0%{left:-38%}100%{left:100%}}
@keyframes afDesignPulse{0%,100%{opacity:.72}50%{opacity:.38}}
@media (prefers-reduced-motion: reduce){.af-design-spinner,.af-design-progress::after,.af-design-skel-title,.af-design-skel-card{animation:none}.af-design-progress::after{left:30%;width:45%}}
`

function displayGitRemote(remote: string | undefined): string {
  const value = remote?.trim()
  if (!value) return ''
  try {
    const url = new URL(value)
    if (['http:', 'https:', 'git:', 'ssh:'].includes(url.protocol)) {
      url.username = ''
      url.password = ''
      url.search = ''
      url.hash = ''
      return url.toString().replace(/\/+$/, '')
    }
  } catch {
    /* SCP 风格原样显示 */
  }
  return value
}

function gitProviderLabel(provider: Project['gitProvider']): string {
  if (provider === 'github') return 'GitHub'
  if (provider === 'gitlab') return 'GitLab'
  if (provider === 'gitea') return 'Gitea'
  return 'Git 服务'
}

function projectNeedsCodePull(project: Project): boolean {
  if (project.gitRemoteUrl && !project.repoPath) return true
  return (project.repositories ?? []).some((repo) => !!repo.gitRemoteUrl && !repo.repoPath)
}

/** 环境页的一节：标题 + 可选说明 + 内容；span=true 时横跨整行。 */
function Section(props: { title: string; hint?: string; span?: boolean; style?: React.CSSProperties; children: React.ReactNode }) {
  return (
    <section style={{ minWidth: 0, gridColumn: props.span ? '1 / -1' : undefined, ...props.style }}>
      <div style={{ fontSize: 12, fontWeight: 600 }}>{props.title}</div>
      {props.hint && <div style={{ fontSize: 10, opacity: 0.55, marginTop: 2 }}>{props.hint}</div>}
      <div style={{ marginTop: 6 }}>{props.children}</div>
    </section>
  )
}

function MenuItem(props: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      role="menuitem"
      className="af-hover"
      onClick={props.onClick}
      style={{ textAlign: 'left', background: 'transparent', border: 'none', padding: '6px 10px', fontSize: 13, borderRadius: 6, cursor: 'pointer', whiteSpace: 'nowrap' }}
    >
      {props.children}
    </button>
  )
}

/** 剪贴板：优先 navigator.clipboard（需要安全上下文），失败退回 execCommand。 */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  }
}

export function WorkbenchPanel({ service, active, workspaceOverride, initialWorkspaceAction, initialNavId, initialProjectId }: PanelProps) {
  const [data, setData] = useState<StateResponse | null>(null)
  // 首次加载没拿到数据时的失败信息；有 data 后保留旧数据，不把界面清成空项目态。
  const [loadFailure, setLoadFailure] = useState<HostFailureInfo | null>(null)
  const lastLoadFailureRef = useRef('')
  const [runtime, setRuntime] = useState<RuntimeView | null>(null)
  // #49：顶部不再展示 error / notice / navNotice（只保留 UpdateStatusBar）。setter 保留：error 仍进事件账本，
  // notice / navNotice 静默；都按原时限自动清空，避免残留。
  const [error, setErrorState] = useState('')
  const [notice, setNotice] = useState('')
  const setError = (message: string) => {
    setErrorState(message)
  }
  // 项目跟着工作区走；同一工作区有多个项目时允许显式切换，并记住选择。
  const [currentSessionId, setCurrentSessionId] = useState('')
  const [workspace, setWorkspace] = useState<WorkspaceInfo | undefined>(workspaceOverride)
  const [workspaceProjectId, setWorkspaceProjectId] = useState('')
  const [creatingSession, setCreatingSession] = useState(false)
  const [creatingWorkspace, setCreatingWorkspace] = useState(false)
  const [sessionPickerOpen, setSessionPickerOpen] = useState(false)
  const [draft, setDraft] = useState('')
  // #161：零可用流程时，看板「让 AI 帮我设计流程并创建任务」的进度 / 失败 / 草稿态。
  const [design, setDesign] = useState<TicketDesignRun | null>(null)
  const [designSlow, setDesignSlow] = useState(false)
  const [ticketHint, setTicketHint] = useState('')
  // #161：切换工作区 / 项目后、state 回来之前的读取态（流程页不闪空态 / 不拿其它作用域模板填充）。
  const [scopeSwitching, setScopeSwitching] = useState(false)
  // #161：流程页 AI 入口真实失败（没有可用工作区 / 会话建不出来 / 初始说明没发出去）时的内联可重试提示。
  const [flowAiError, setFlowAiError] = useState<{
    message: string
    mode: Exclude<WorkflowAiMode, 'create'>
    ctx: { templateName?: string; templateId?: string; revision?: number }
  } | null>(null)
  const ticketInputRef = useRef<HTMLInputElement>(null)
  const prevScopeKeyRef = useRef('')
  const [newProject, setNewProject] = useState('')
  const [newProjectOpen, setNewProjectOpen] = useState(false)
  const [bindProjectId, setBindProjectId] = useState('')
  const [templateId, setTemplateId] = useState('')
  const [openTicket, setOpenTicketState] = useState(() => loadOpenTicket(workspaceOverride?.workspaceId))
  // #16 导航：tab params.nav 带来的待应用意图、agent 来源轻提示、看板 / 收件箱 2s 高亮、
  // open_round 的展开滚动目标、open_board 的视图切换请求。
  const [navigationIntent, setNavigationIntent] = useState<NavigationIntent | null>(null)
  const [navNotice, setNavNotice] = useState('')
  const [highlightTicket, setHighlightTicket] = useState<{ id: string; seq: number } | null>(null)
  const [highlightEvent, setHighlightEvent] = useState<{ id: string; seq: number } | null>(null)
  /** #131：收件箱 → 详情处理区焦点（focus 锚点 + 1.6s 高亮）；换票/普通入口清空。 */
  const [detailFocus, setDetailFocus] = useState<{ ticketId: string; focus: string; seq: number } | null>(null)
  /** #131：收件箱筛选受控（父任务入口切到「待你回复」）。 */
  const [inboxFilter, setInboxFilter] = useState<'all' | 'reply' | 'acceptance' | 'confirm' | 'release'>('all')
  const [roundFocus, setRoundFocus] = useState<{ ticketId: string; node: string; round: number; seq: number } | null>(null)
  const [boardViewRequest, setBoardViewRequest] = useState<{ view: 'kanban' | 'list'; seq: number } | null>(null)
  const [explicitProjectId, setExplicitProjectId] = useState(initialProjectId ?? '')
  const navigationSeqRef = useRef(0)
  const pendingSessionSwitchRef = useRef<string | null>(null)
  // ack.warnings：部分应用（跳过的会话切换）的显式码 + 文案。apply 只同步快照它，不等后台补切会话。
  const navigationWarningsRef = useRef<string[]>([])
  const [query, setQuery] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  // #30「显示子任务」：默认只看顶层任务，父卡片显示子任务进度摘要；选择记在本地（纯 UI 偏好）。
  const [showSubtasks, setShowSubtasks] = useState(() => {
    try {
      return localStorage.getItem('alflow.showSubtasks') === '1'
    } catch {
      return false
    }
  })
  const changeShowSubtasks = (next: boolean) => {
    setShowSubtasks(next)
    try {
      if (next) localStorage.setItem('alflow.showSubtasks', '1')
      else localStorage.removeItem('alflow.showSubtasks')
    } catch {
      // 只影响本次会话。
    }
  }
  const [tab, setTab] = useState<Tab>(initialTabFor(initialWorkspaceAction))
  const [workspaceBindingMode, setWorkspaceBindingMode] = useState(initialBindingModeFor(initialWorkspaceAction))
  useEffect(() => {
    setWorkspaceBindingMode(false)
    setTab('board')
  }, [initialWorkspaceAction, workspaceOverride?.workspaceId])
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  // 工作台与右侧会话的分栏：平台用 --workbench-business-width 控制，这里给一个可拖动的手柄并记住宽度。
  const rootRef = useRef<HTMLDivElement>(null)
  const [roles, setRoles] = useState<RoleDef[]>([])
  const [projectTypes, setProjectTypes] = useState<ProjectTypeDef[]>([])
  const [ticketRole, setTicketRole] = useState('')
  // 建票选流程（#18）：只有项目登记了多套流程时才出现；缺省用项目默认流程。
  const [ticketWorkflowPick, setTicketWorkflowPick] = useState('')
  const [setupDraft, setSetupDraft] = useState('')
  const [repoDraft, setRepoDraft] = useState('')
  const [worktreesDraft, setWorktreesDraft] = useState('')
  const [branchDraft, setBranchDraft] = useState('')
  const [secretKeys, setSecretKeys] = useState<string[]>([])
  const [secretKey, setSecretKey] = useState('')
  const [secretValue, setSecretValue] = useState('')
  const [undo, setUndo] = useState<{ ticketId: string; text: string; until: number } | null>(null)
  // M21：拖到「完成」但还有后续节点时，先弹确认框（列出剩余节点 + 原因）。
  const [skipAsk, setSkipAsk] = useState<{ ticket: Ticket; to: string; nodes: Array<{ nodeId: string; title: string }> } | null>(null)
  const [snapshots, setSnapshots] = useState<SnapshotManifest[] | null>(null)
  // 导入导出走面板内弹层：Desktop（Electron）不支持 window.prompt，a[download] 也会被丢掉。
  const [dataModal, setDataModal] = useState<'importTemplate' | 'importJson' | 'export' | null>(null)
  const [dataText, setDataText] = useState('')
  const [exportJson, setExportJson] = useState('')
  const [exportPath, setExportPath] = useState('')
  // 「导入 workflow 模板…」弹窗的两个勾选：登记到当前项目 / 设为项目默认（#28）。
  const [importChoice, setImportChoice] = useState<TemplateRegisterChoice>({ register: true, setDefault: false })
  // #24 FR-14：导入成功后登记失败时保持弹窗打开，重试只登记、不重复导入。
  const [importedTemplateId, setImportedTemplateId] = useState('')
  // 运行中节点子代理的实时输出（tickets.liveNodes 轮询）；看板卡片显示「节点 · 运行中 + 最新一行」。
  const [live, setLive] = useState<Record<string, Record<string, LiveNode>>>({})
  // 列表 / 看板 / 详情共用的执行状态（tickets.executionStatuses 轮询）。
  // 不能让看板自己从 summary 猜：#90 的「0 failed」会被当成异常停止，#87 会和详情显示不一致。
  const [executionStatuses, setExecutionStatuses] = useState<Record<string, TicketExecutionStatus>>({})
  const searchRef = useRef<HTMLInputElement>(null)

  const state = data?.state
  const loadPhase = workbenchLoadPhase(data !== null, loadFailure)
  const projects = useMemo(() => (state?.projects ?? []).filter((p) => !p.archived), [state])
  const workflows = state?.workflows ?? []
  const workspaceId = workspace?.workspaceId
  useEffect(() => {
    if (!workspaceId) {
      setWorkspaceProjectId('')
      return
    }
    try {
      setWorkspaceProjectId(localStorage.getItem(`alflow.workspaceProject.${workspaceId}`) ?? '')
    } catch {
      setWorkspaceProjectId('')
    }
  }, [workspaceId])
  const setOpenTicket = (ticketId: string) => {
    setOpenTicketState(ticketId)
    saveOpenTicket(workspaceId ?? workspaceOverride?.workspaceId, ticketId)
  }
  useEffect(() => {
    if (workspaceId) setOpenTicketState(loadOpenTicket(workspaceId))
  }, [workspaceId])
  const workspaceProjects = useMemo(() => workspaceProjectsFor(projects, workspaceId), [projects, workspaceId])
  const unboundProjects = useMemo(() => projects.filter((p) => !p.workspaceId), [projects])
  const openTicketProjectId = useMemo(
    () => state?.tickets.find((ticket) => ticket.id === openTicket)?.projectId,
    [state, openTicket],
  )
  // 显式项目参数（tab params.projectId / 跨项目导航）：项目未绑定工作区时也认，
  // 否则 workspaceProjectsFor 会把「只带 projectId 的标签」过滤成空。
  const project = useMemo(() => {
    if (explicitProjectId) {
      const pinned = projects.find((item) => item.id === explicitProjectId)
      if (pinned) return pinned
    }
    return pickWorkspaceProject(projects, workspaceId, {
      preferredId: workspaceProjectId,
      openTicketProjectId,
      currentSessionId,
      workspacePath: workspace?.path,
      workspaceTitle: workspace?.title,
    })
  }, [projects, workspaceId, workspaceProjectId, openTicketProjectId, currentSessionId, workspace?.path, workspace?.title, explicitProjectId])
  const chooseWorkspaceProject = (projectId: string) => {
    setExplicitProjectId('')
    setWorkspaceProjectId(projectId)
    if (!workspaceId) return
    try {
      localStorage.setItem(`alflow.workspaceProject.${workspaceId}`, projectId)
    } catch {
      // 选择仍保留在当前面板状态里。
    }
  }
  const stateRef = useRef<StateResponse | null>(null)
  stateRef.current = data
  const openTicketRef = useRef('')
  openTicketRef.current = openTicket
  const projectIdRef = useRef<string | undefined>(undefined)
  projectIdRef.current = project?.id
  const workspaceIdRef = useRef<string | undefined>(undefined)
  workspaceIdRef.current = workspaceId
  const loadedScopeRef = useRef('')
  const pollingStateRef = useRef(false)
  const pollingRuntimeRef = useRef(false)
  const allTickets = useMemo(() => (state?.tickets ?? []).filter((t) => !project || t.projectId === project.id), [state, project])
  const visibleTickets = useMemo(() => allTickets.filter((t) => showArchived || !t.archived), [allTickets, showArchived])
  const roleLabel = useMemo(() => Object.fromEntries(roles.map((r) => [r.role, r.label])), [roles])
  // #164：任务引用渲染需要的索引与导航回调。索引推进 ticket-directory（当前项目实时、其它项目一次批量）。
  const ticketRefHandlers = useMemo<TicketRefHandlers>(() => ({
    openTicket: (ticketId, round) => {
      void openTicketReference(ticketId, round, (text) => setNotice(text))
    },
    openSession: (sessionId) => {
      if (!service) {
        setNotice('无法打开该会话：当前宿主未提供会话切换能力')
        return
      }
      let archived = false
      try {
        archived = service.archivedSessionIds?.().includes(sessionId) === true
      } catch {
        archived = false
      }
      if (archived) {
        setNotice('无法打开该会话：已归档或不存在')
        return
      }
      try {
        const pending = service.showSession(sessionId) as unknown
        if (pending && typeof (pending as Promise<unknown>).then === 'function') {
          void (pending as Promise<unknown>).catch(() => setNotice('无法打开该会话：已归档或不存在'))
        }
      } catch {
        setNotice('无法打开该会话：已归档或不存在')
      }
    },
    openInbox: (eventId) => {
      const exists = !!eventId && (state?.inbox ?? []).some((event) => event.id === eventId)
      if (eventId && !exists) setNotice('未找到该收件箱事件，已打开收件箱')
      void openInboxReference(exists ? eventId : undefined)
    },
    openDocument: (ticketNumber, projectId, href) => {
      const candidates = resolveTicketRefCandidates(getTicketDirectorySnapshot().index, ticketNumber, projectId)
      const ticket = candidates[0]?.ticket
      void openHref(href, ticket?.id)
    },
    openProject: (projectId) => {
      const target = state?.projects.find((item) => item.id === projectId)
      if (!target || target.archived) {
        setNotice('项目不存在或已归档，未切换')
        return
      }
      void openProjectReference(projectId)
    },
    notify: (text) => setNotice(text),
  }), [state, service])
  useEffect(() => {
    if (!state) return
    publishWorkbenchState(state, project?.id, roleLabel, data?.revision)
  }, [state, project?.id, roleLabel, data?.revision])
  useEffect(() => () => clearWorkbenchPanelDirectory(), [])
  // #161：建票只认「已登记且本作用域存在」的流程；不再回退到未登记模板。
  const projectWorkflowReady = useMemo(() => workflowReady(project, workflows), [project, workflows])
  const ticketCopy = ticketBarCopy(projectWorkflowReady)
  const ticketWorkflowOptions = useMemo(() => availableWorkflowIds(project, workflows), [project, workflows])
  const ticketWorkflowId = ticketWorkflowOptions.includes(ticketWorkflowPick)
    ? ticketWorkflowPick
    : (project?.defaultWorkflowId && ticketWorkflowOptions.includes(project.defaultWorkflowId)
      ? project.defaultWorkflowId
      : ticketWorkflowOptions[0] ?? '')
  const tickets = useMemo(() => searchTickets(visibleTickets, query), [visibleTickets, query])
  const selected = allTickets.find((t) => t.id === openTicket)
  const activities = useMemo(
    () => (state?.activities ?? []).filter((a) => a.ticketId === openTicket).sort((a, b) => a.at - b.at),
    [state, openTicket],
  )
  // 收件箱只看当前项目的：别的工作区的项目，切到那个工作区再看。
  const inbox = useMemo(() => {
    const byTicket = new Map((state?.tickets ?? []).map((t) => [t.id, t.projectId]))
    return (state?.inbox ?? []).filter((e) => {
      const pid = e.projectId ?? (e.ticketId ? byTicket.get(e.ticketId) : undefined)
      return !project || pid === project.id
    }) as InboxEvent[]
  }, [state, project?.id])
  // #131 收件箱：state.inbox 经 #130 过滤后交给客户端；这里再做一次 canonical 必填校验（fail-closed），
  // 不读 legacy type/kind。没有 canonical 字段的旧记录不会进入收件箱（宁缺勿噪）。
  const userInbox = useMemo(() => userTodosFrom(inbox), [inbox])
  const projectNames = useMemo(() => Object.fromEntries((state?.projects ?? []).map((p) => [p.id, p.name])), [state])
  const secretAudit = useMemo(
    () => (state?.activities ?? []).filter((a) => a.projectId === project?.id && a.type === 'secret').slice(-3),
    [state, project?.id],
  )
  const userInboxUnread = useMemo(() => countUnreadTodos(userInbox), [userInbox])
  // #131：未读徽标只统计 user pending 且 read=false（main/log/已关闭不计）。
  const unreadByTicket = useMemo(() => {
    const map: Record<string, number> = {}
    for (const e of userInbox) {
      if (e.read || !e.ticketId) continue
      map[e.ticketId] = (map[e.ticketId] ?? 0) + 1
    }
    return map
  }, [userInbox])

  const clearConnectionError = () => setErrorState((current) => (
    /^(本地 DSH 宿主已断开|DSH 返回了)/.test(current) ? '' : current
  ))
  const reload = () => {
    const scope = projectIdRef.current ?? workspaceIdRef.current ?? ''
    const revision = loadedScopeRef.current === scope ? stateRef.current?.revision : undefined
    return fetchState({
      ...(projectIdRef.current ? { projectId: projectIdRef.current } : {}),
      ...(workspaceIdRef.current ? { workspaceId: workspaceIdRef.current } : {}),
      ...(revision !== undefined ? { revision } : {}),
    }).then((response) => {
      clearConnectionError()
      lastLoadFailureRef.current = ''
      setLoadFailure(null)
      if (response.unchanged) return
      loadedScopeRef.current = response.projectId ?? scope
      setData(response)
    }).catch((e: Error) => {
      const failure = hostFailureInfo(e)
      const failureKey = `${failure.kind}:${failure.status ?? ''}`
      if (lastLoadFailureRef.current !== failureKey) {
        // 只在连接状态变化时留一条日志，便于下次复现 401 / 断连；自动重试不刷屏。
        lastLoadFailureRef.current = failureKey
        console.warn(`[alflow-workbench] 读取工作台失败（${failureKey}），自动重连中`)
      }
      setLoadFailure(failure)
      // 宿主重启 / 切网 / 热更新期间的短暂失败由自动重连处理，不反复写问题账本。
      if (!failure.retryable) setError(e.message)
    })
  }
  const reloadRuntime = () => fetchRuntime()
    .then((value) => {
      clearConnectionError()
      setRuntime(value)
    })
    .catch((e: Error) => {
      const failure = hostFailureInfo(e)
      if (!failure.retryable) setError(e.message)
    })
  const pollState = () => {
    if (pollingStateRef.current) return
    pollingStateRef.current = true
    void reload().finally(() => {
      pollingStateRef.current = false
    })
  }
  const pollRuntime = () => {
    if (pollingRuntimeRef.current) return
    pollingRuntimeRef.current = true
    void reloadRuntime().finally(() => {
      pollingRuntimeRef.current = false
    })
  }
  const retryInitialLoad = () => {
    setLoadFailure(null)
    pollState()
  }
  // 首次加载失败：加载中 / 加载失败两种状态之外不渲染空项目态；这里自动重试，恢复后 reload 直接写入 data。
  useEffect(() => {
    if (loadPhase !== 'failed' || !loadFailure) return
    const timer = setInterval(() => {
      if (!document.hidden) pollState()
    }, loadFailure.retryable ? 1500 : 5000)
    return () => clearInterval(timer)
  }, [loadPhase, loadFailure])
  // 点击任意任务：入口 → navigateFromUi(open_ticket) → Host 校验 → 统一应用器 commit。
  // 提交侧仍在这里：setOpenTicket + 受守卫的「切到任务主会话」（含归档 / 未知会话预检）。
  const switchToTicketSession = (ticket: Ticket) => {
    const home = ticket.sessionId ?? ticket.creatorSessionId
    if (!home || !service) return
    if (service.currentSession?.() === home) return
    const owned = (sessionId?: string | null) => {
      if (!sessionId) return false
      if (!service.ownsSession) return true
      try {
        return service.ownsSession(sessionId)
      } catch {
        return true
      }
    }
    // 只切到当前工作台拥有的会话；否则 DSH 会退出工作台，反而看不到任务详情。
    if (!owned(home)) {
      setNotice(`任务 #${ticket.number} 绑定的主会话不在当前工作台，未切换会话`)
      return
    }
    // #16 §3.3 归档预检 / unknown session 兜底：详情照常打开，只提示不切换。
    const outcome = showTicketSessionGuarded(service, ticket.number, home, setNotice)
    if (outcome === 'session_archived') {
      navigationWarningsRef.current.push(`session_archived: 任务 #${ticket.number} 绑定的主会话已归档，未切换会话`)
    } else if (outcome === 'session_not_found') {
      navigationWarningsRef.current.push(`session_not_found: 任务 #${ticket.number} 绑定的主会话不存在，未切换会话`)
    }
  }

  /** 提交侧：打开详情（setOpenTicket）并做受守卫的会话切换；跨项目刚切换、state 还没到时挂起。 */
  const openTicketDetail = (id: string) => {
    setOpenTicket(id)
    const ticket = stateRef.current?.state?.tickets.find((x) => x.id === id)
    if (!ticket) {
      pendingSessionSwitchRef.current = id
      return
    }
    pendingSessionSwitchRef.current = null
    switchToTicketSession(ticket)
  }

  /** UI 入口（看板卡片 / 父子任务链接 / 收件箱「查看」/ 通知点击）：统一走 ui.navigate(open_ticket)。 */
  const openTicketFromUi = (id: string, focus?: string) => {
    const ticket = state?.tickets.find((x) => x.id === id)
    // 现有跨项目守卫：任务在别的工作区项目里时保留原提示，不自动切工作区。
    if (ticket && (!project || ticket.projectId !== project.id)) {
      const other = state?.projects.find((p) => p.id === ticket.projectId)
      setNotice(`任务 #${ticket.number} 在项目「${other?.name ?? ''}」里，请切到它所在的工作区`)
      return
    }
    // #131：收件箱主操作直达处理区（reply / acceptance / …），不先落在详情顶部。
    if (focus) setDetailFocus({ ticketId: id, focus, seq: ++navigationSeqRef.current })
    else setDetailFocus(null)
    void navigateFromUi({ action: 'open_ticket', ticket: id })
  }
  // #16 导航提交依赖：plan 只经 commitNavigation 写这些面板状态（tab / 详情 / 折叠轮次 / 文档 / 高亮）。
  const showNavigationNotice = (text: string, ttlMs?: number) => {
    if (ttlMs) setNavNotice(text)
    else setNotice(text)
  }
  const commitDepsRef = useRef<NavigationCommitDeps | null>(null)
  commitDepsRef.current = {
    setTab: (next) => setTab(next),
    openTicketDetail: (id) => openTicketDetail(id),
    closeTicketDetail: () => setOpenTicket(''),
    expandRound: (round, ticketId) => setRoundFocus({ ...round, ticketId: ticketId ?? '', seq: ++navigationSeqRef.current }),
    openDocument: ({ href, ticketId }) => {
      void openHref(href, ticketId).catch((error) => {
        setNotice(`打开文档失败：${error instanceof Error ? error.message : String(error)}`)
      })
    },
    highlightTicket: (id) => setHighlightTicket({ id, seq: ++navigationSeqRef.current }),
    highlightEvent: (id) => setHighlightEvent({ id, seq: ++navigationSeqRef.current }),
    setBoardView: (view) => setBoardViewRequest({ view, seq: ++navigationSeqRef.current }),
    chooseProject: (projectId) => {
      // #16 复审 F5：同项目导航不重复 chooseWorkspaceProject（那会每次写 localStorage、清 explicitProjectId）。
      if (!navigationProjectSwitches(projectId, projectIdRef.current)) return
      chooseWorkspaceProject(projectId)
      if (!workspaceProjects.some((p) => p.id === projectId)) setExplicitProjectId(projectId)
    },
    notice: showNavigationNotice,
  }
  useEffect(() => {
    // #16 复审 F1：apply 永远同步返回 warnings，不等 state / 后台补切会话（Host 1.5s 改投窗口）。
    const target = createCommitNavigationTarget({
      deps: () => commitDepsRef.current!,
      state: () => ({
        ...(projectIdRef.current ? { projectId: projectIdRef.current } : {}),
        ...(workspaceIdRef.current ? { workspaceId: workspaceIdRef.current } : {}),
      }),
      notice: showNavigationNotice,
      warnings: navigationWarningsRef,
    })
    return registerNavigationTarget(target)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    // #161：切工作区 / 项目时先标记读取态；等本次 state 回来再落到页面，避免先闪旧作用域的空态或模板。
    const scopeKey = `${workspaceId ?? ''}|${project?.id ?? ''}`
    const changed = prevScopeKeyRef.current !== '' && prevScopeKeyRef.current !== scopeKey
    prevScopeKeyRef.current = scopeKey
    if (changed) setScopeSwitching(true)
    void reload().finally(() => setScopeSwitching(false))
    void reloadRuntime()
    void command({ op: 'workbench.checkUpdate', input: {} })
      .then(() => reloadRuntime())
      .catch(() => undefined)
  }, [workspaceId, project?.id])
  // #161：切项目后清掉上一个项目的设计进度 / 提示，避免设计态跟到别的项目。
  useEffect(() => {
    setDesign(null)
    setDesignSlow(false)
    setTicketHint('')
    setFlowAiError(null)
  }, [project?.id])
  // #161：设计超过 20 秒只改第二行提示，不报错、不自动重试。
  useEffect(() => {
    if (design?.phase !== 'designing') {
      setDesignSlow(false)
      return
    }
    const timer = setTimeout(() => setDesignSlow(true), 20_000)
    return () => clearTimeout(timer)
  }, [design?.phase, design?.startedAt])
  // #161：设计成功的唯一事实是「出现新任务」（state 轮询 / 用户回来都会刷新）；成功后恢复工具栏与默认流程。
  useEffect(() => {
    if (design?.phase !== 'designing' || !project || !state) return
    const baseline = new Set(design.baselineIds)
    const created = state.tickets.some((ticket) => ticket.projectId === project.id && !baseline.has(ticket.id))
    if (!created) return
    setDesign(null)
    setDesignSlow(false)
    setDraft((value) => (value.trim() === design.title.trim() ? '' : value))
  }, [state, design, project])
  // 面板没有推送：每 5s 刷一次状态，让 main 在会话里建的票 / 派发的子代理 / 状态迁移能出现在看板上（页面不可见时不刷）。
  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) pollState()
      if (!document.hidden) pollRuntime()
    }, 5000)
    // 页面从后台回来时立刻刷一次：不可见期间没轮询，回来的第一眼不能是旧数据。
    const onVisible = () => {
      if (document.hidden) return
      pollState()
      pollRuntime()
      void command({ op: 'workbench.checkUpdate', input: {} })
        .then(() => pollRuntime())
        .catch(() => undefined)
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    window.addEventListener('online', onVisible)
    window.addEventListener('pageshow', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
      window.removeEventListener('online', onVisible)
      window.removeEventListener('pageshow', onVisible)
    }
  }, [])
  // 有运行中的节点子代理时每 3s：读一次各节点的最新输出（卡片实时行 + 详情 transcript）；没有就停。
  const runningTicketIds = useMemo(
    () => (state?.tickets ?? [])
      .filter((t) => {
        if (t.projectId !== project?.id || t.archived) return false
        if (hasRunningNode(t)) return true
        return false
      })
      .map((t) => t.id),
    [state, project?.id],
  )
  const runningKey = runningTicketIds.join(',')
  useEffect(() => {
    if (!runningKey) {
      setLive({})
      return
    }
    let busy = false
    const tick = async () => {
      if (busy || document.hidden || !!openTicketRef.current) return
      busy = true
      try {
        const r = await command<Record<string, Record<string, LiveNode>>>({ op: 'tickets.liveNodes', input: { ticketIds: runningKey.split(',') } })
        if (r.ok && r.result) {
          setLive((previous) => JSON.stringify(previous) === JSON.stringify(r.result) ? previous : r.result!)
        }
      } catch {
        // 下一轮再试
      } finally {
        busy = false
      }
    }
    void tick()
    const timer = setInterval(() => void tick(), 3000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runningKey])
  // 没在跑的票也要有状态：当前节点没派发 / pass 等 gate 流转 / plan 模式受限需要重派。
  // 只查非终态票，和 state 的 5s 刷新同频；一次批量请求，避免每张票各拉一次。
  const statusTicketIds = useMemo(
    () => allTickets.filter((t) => !t.archived && t.status !== 'done' && t.status !== 'cancelled').map((t) => t.id),
    [allTickets],
  )
  const statusKey = statusTicketIds.join(',')
  useEffect(() => {
    if (!statusKey) {
      setExecutionStatuses({})
      return
    }
    let busy = false
    const tick = async () => {
      if (busy || document.hidden || !!openTicketRef.current) return
      busy = true
      try {
        const r = await command<Record<string, TicketExecutionStatus>>({
          op: 'tickets.executionStatuses',
          input: { ticketIds: statusKey.split(',') },
        })
        if (r.ok && r.result) {
          setExecutionStatuses((previous) => JSON.stringify(previous) === JSON.stringify(r.result) ? previous : r.result!)
        }
      } catch {
        // 下一轮再试；状态缺失时看板用本地兜底。
      } finally {
        busy = false
      }
    }
    void tick()
    const timer = setInterval(() => void tick(), 2000)
    return () => clearInterval(timer)
  }, [statusKey])
  // #16 导航：tab params.nav 指到的暂存意图 → 等 workspace 同步到位 → 交回统一应用器（apply → ack）。
  useEffect(() => {
    if (!initialNavId) return
    const intent = takePendingNavigation(initialNavId)
    if (intent) setNavigationIntent(intent)
  }, [initialNavId])

  useEffect(() => {
    if (!navigationIntent) return
    // tab params 的新工作区要先经 tick effect 写进 state；等 workspaceId 换过来再 apply。
    if (navigationIntent.workspaceId && workspaceId !== navigationIntent.workspaceId) return
    const intent = navigationIntent
    setNavigationIntent(null)
    void getNavigationRuntime()?.applyIntent(intent)
  }, [navigationIntent, workspaceId])

  useEffect(() => {
    getNavigationRuntime()?.stateChanged()
  }, [workspaceId, project?.id])

  useEffect(() => {
    if (!initialProjectId) return
    setExplicitProjectId(initialProjectId)
  }, [initialProjectId])

  // 跨项目刚切换时 state 还没到：ticket 到了再在后台补「切到任务主会话」（同一套归档 / 未知会话守卫）。
  // #16 复审 F1：这里不再被 ack 等待 —— apply 已同步返回、立即 ack；补切会话的 warnings 不阻塞结算。
  useEffect(() => {
    const id = pendingSessionSwitchRef.current
    if (!id) return
    const ticket = state?.tickets.find((x) => x.id === id)
    if (!ticket) return
    pendingSessionSwitchRef.current = null
    switchToTicketSession(ticket)
  }, [state, openTicket])

  // 离开该票就清掉 open_round 的展开目标：避免回到其它票时同名轮次被误滚 / 误展开。
  useEffect(() => {
    if (roundFocus && roundFocus.ticketId !== openTicket) setRoundFocus(null)
  }, [openTicket, roundFocus])

  useEffect(() => {
    if (!navNotice) return
    const timer = setTimeout(() => setNavNotice(''), NAVIGATION_NOTICE_MS)
    return () => clearTimeout(timer)
  }, [navNotice])

  useEffect(() => {
    if (!highlightTicket) return
    const timer = setTimeout(() => setHighlightTicket(null), NAVIGATION_HIGHLIGHT_MS)
    return () => clearTimeout(timer)
  }, [highlightTicket?.seq])

  useEffect(() => {
    if (!highlightEvent) return
    const timer = setTimeout(() => setHighlightEvent(null), NAVIGATION_HIGHLIGHT_MS)
    return () => clearTimeout(timer)
  }, [highlightEvent?.seq])
  const reloadRoles = () =>
    command<{ projectTypes: ProjectTypeDef[]; roles: RoleDef[] }>({ op: 'roles.list', input: {} })
      .then((r) => {
        if (r.ok && r.result) {
          setProjectTypes(r.result.projectTypes)
          setRoles(r.result.roles)
        }
      })
      .catch(() => undefined)
  useEffect(() => {
    void reloadRoles()
  }, [])
  // 环境字段以本地库为准：切换项目、同步更新或拉取代码写入新路径时都回填页面。
  // 依赖使用内容值而不是 Project 对象引用，普通状态刷新不会冲掉用户正在编辑的草稿。
  const persistedEnvironment = environmentDraftsFromProject(project)
  useEffect(() => {
    setSetupDraft(persistedEnvironment.setup)
    setRepoDraft(persistedEnvironment.repoPath)
    setWorktreesDraft(persistedEnvironment.worktreesRoot)
    setBranchDraft(persistedEnvironment.baseBranch)
  }, [
    project?.id,
    persistedEnvironment.setup,
    persistedEnvironment.repoPath,
    persistedEnvironment.worktreesRoot,
    persistedEnvironment.baseBranch,
  ])
  // secret 只读取名称；值和列表属于本机配置，不随项目同步。
  useEffect(() => {
    setSecretKeys([])
    if (project?.id) {
      void command<{ keys: string[] }>({ op: 'secrets.list', input: { projectId: project.id } }).then((r) => {
        if (r.ok && r.result) setSecretKeys(r.result.keys)
      })
    }
  }, [project?.id])
  useEffect(() => {
    if (!templateId && workflows[0]) setTemplateId(workflows[0].templateId)
  }, [workflows, templateId])

  // 当前会话轮询：项目跟工作区走，用户在 Desktop 侧栏切到别的会话 / 工作区时面板要跟着切。2s 一次 + 回前台 / 面板激活时立刻刷。
  useEffect(() => {
    const tick = () => {
      const id = service?.currentSession?.() ?? ''
      setCurrentSessionId((prev) => (prev === id ? prev : id))
      const next = workspaceOverride ?? (id && service?.workspaceFor ? service.workspaceFor(id) : undefined)
      setWorkspace((prev) => (prev?.workspaceId === next?.workspaceId ? prev : next))
    }
    tick()
    const timer = setInterval(() => {
      if (!document.hidden) tick()
    }, 2000)
    const onVisible = () => {
      if (!document.hidden) tick()
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [
    service,
    active,
    workspaceOverride?.workspaceId,
    workspaceOverride?.title,
    workspaceOverride?.path,
  ])

  // 老项目迁移：只自动绑定“明确匹配当前工作区”的唯一项目（名称或仓库路径相同），
  // 绝不把所有未绑定项目一起塞进同一个工作区。
  useEffect(() => {
    if (!workspaceId || !state) return
    if (workspaceProjects.length > 0) return
    const unbound = state.projects.filter((p) => !p.archived && !p.workspaceId)
    if (!unbound.length) return
    const norm = (value: string | undefined) => (value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    const matches = unbound.filter((p) =>
      (!!workspace?.path && !!p.repoPath && norm(workspace.path) === norm(p.repoPath)) ||
      (!!workspace?.title && p.name.trim() === workspace.title.trim()),
    )
    if (matches.length !== 1) return
    void command({ op: 'project.update', input: { id: matches[0]!.id, workspaceId } })
      .then((r) => (r.ok ? reload() : undefined))
      .catch(() => undefined)
  }, [state, workspaceId, workspace?.path, workspace?.title, workspaceProjects.length])

  // 快捷键走捕获阶段并 stopPropagation：Esc 只关我们自己的浮层（菜单 / 快照 / 详情），
  // 不能再冒泡到 Desktop 的全局 Esc 把整个嵌入面板关掉；⌘K 同理不交给 Desktop。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        e.stopPropagation()
        searchRef.current?.focus()
        return
      }
      if (e.key === 'Escape') {
        if (menuOpen) {
          e.preventDefault()
          e.stopPropagation()
          setMenuOpen(false)
        } else if (dataModal) {
          e.preventDefault()
          e.stopPropagation()
          setDataModal(null)
        } else if (snapshots) {
          e.preventDefault()
          e.stopPropagation()
          setSnapshots(null)
        } else if (openTicket) {
          e.preventDefault()
          e.stopPropagation()
          setOpenTicket('')
        }
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [snapshots, openTicket, menuOpen, dataModal])

  // 「更多」菜单：点菜单外面关闭。
  useEffect(() => {
    if (!menuOpen) return
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [menuOpen])

  useEffect(() => {
    if (!undo) return
    const timer = setTimeout(() => setUndo(null), Math.max(0, undo.until - Date.now()))
    return () => clearTimeout(timer)
  }, [undo])

  useEffect(() => {
    if (!error) return
    const timer = setTimeout(() => setError(''), 6000)
    return () => clearTimeout(timer)
  }, [error])

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 6000)
    return () => clearTimeout(timer)
  }, [notice])

  const createProject = async () => {
    const name = newProject.trim()
    if (!name) return
    if (!workspaceId) return setError('先在右侧打开一个会话：项目绑定到会话所在的工作区。')
    const r = await command<Project>({
      op: 'project.create',
      input: { name, defaultWorkflowId: templateId || undefined, workspaceId },
    })
    if (!r.ok) return setError(r.error?.message ?? '创建失败')
    if (r.result) chooseWorkspaceProject(r.result.id)
    setNewProject('')
    setNewProjectOpen(false)
    setWorkspaceBindingMode(false)
    setTab('board')
    await reload()
  }
  // #116：输入法组合中的回车只上屏，不创建项目 / 任务。
  const newProjectEnter = useEnterSubmit(() => void createProject())

  const bindExistingProject = async () => {
    if (!workspaceId || !bindProjectId) return
    const r = await command({ op: 'project.update', input: { id: bindProjectId, workspaceId } })
    if (!r.ok) return setError(r.error?.message ?? '绑定项目失败')
    chooseWorkspaceProject(bindProjectId)
    setBindProjectId('')
    setNotice('已把项目绑定到当前工作区')
    await reload()
  }

  const unbindCurrentProject = async () => {
    if (!workspaceId || !project) return
    if (!window.confirm(`解除工作区与项目「${project.name}」的绑定？这只解除工作区关联，不会删除任何任务。`)) return
    const r = await command<Project>({ op: 'project.update', input: { id: project.id, workspaceId: '' } })
    if (!r.ok) return setError(r.error?.message ?? '解除项目绑定失败')
    if (workspaceProjectId === project.id) chooseWorkspaceProject('')
    setBindProjectId('')
    setNotice('已解除当前项目绑定，可在空态里选择“绑定已有项目”')
    await reload()
  }

  // 新会话 = 新任务：在当前工作区新建一个 Desktop 会话（平台会切到它并收起本面板），
  // 再往输入框里放一句任务说明——#142 起不再登记项目 main，会话建票后自动成为该票 owner。
  const createSessionWithModel = async (model?: ModelPick | null, sessionTitle?: string) => {
    if (!service?.newSession) return setError('当前 Desktop 不支持从工作台新建会话。')
    const wsId = workspaceId ?? service.defaultWorkspace?.()?.workspaceId
    if (!wsId) return setError('没有可用的工作区：先点「新建工作区…」选一个项目文件夹。')
    setCreatingSession(true)
    try {
      const r = await startTask(service, wsId, model, sessionTitle)
      if (r.titleResult && !r.titleResult.ok) setNotice(`会话已创建，但标题设置失败：${r.titleResult.error ?? '未知原因'}`)
      if (r.modelResult && !r.modelResult.ok) setNotice(`会话已创建，但模型应用失败：${r.modelResult.error ?? '未知原因'}`)
    } catch (e) {
      setError(`新建会话失败：${(e as Error).message}`)
    } finally {
      setCreatingSession(false)
    }
  }
  const openSessionPicker = () => setSessionPickerOpen(true)

  // 新建工作区：走平台 newWorkspaceSession（原生目录选择器 → 注册工作区 → 在里面建一个绑定本工作台的会话并切过去）。
  // 平台自己的入口（主区域的「新建工作区并开始对话」）只在「工作台激活但没有绑定会话」时才出现，任务会话开着时看不到。
  const startWorkspace = async () => {
    if (!service?.newWorkspaceSession) return setError('当前 Desktop 不支持从工作台新建工作区：请点左侧会话列表右上角的「添加工作区」。')
    setCreatingWorkspace(true)
    try {
      const pending = service.newWorkspaceSession()
      service.run?.(pending)
      await pending // 用户在目录选择器里取消时返回 undefined，不算失败
    } catch (e) {
      setError(`新建工作区失败：${(e as Error).message}`)
    } finally {
      setCreatingWorkspace(false)
    }
  }

  const createTicket = async () => {
    if (!draft.trim() || !project) return
    const r = await command<CreateTicketResult>({
      op: 'ticket.create',
      input: {
        projectId: project.id,
        title: draft.trim(),
        actor: 'user',
        ...(currentSessionId ? { creatorSessionId: currentSessionId } : {}),
        ...(ticketRole ? { assigneeRole: ticketRole } : {}),
        ...(ticketWorkflowOptions.length > 1 && ticketWorkflowId ? { workflowId: ticketWorkflowId } : {}),
      },
    })
    if (!r.ok) return setError(r.error?.message ?? '新建任务没有成功，请再试一次')
    // #161 F6：后端仍判定没有可用流程时，不报错——转入 AI 设计路径，用宿主给的 instruction 初始化会话。
    if (r.result && r.result.created === false && r.result.status === 'needs_workflow_design') {
      void startTicketDesign({ title: draft.trim(), role: ticketRole, instruction: r.result.nextAction?.instruction })
      return
    }
    setTicketHint('')
    setDraft('')
    await reload()
  }

  /**
   * #161：零可用流程时，看板主操作 = 新建 / 复用 AI 设计会话，把用户任务文本原样带过去。
   * 不先调 ticket.create（避免旧后端在无流程时落到未登记模板）；设计好的流程由宿主自动带 builder 完成。
   */
  const startTicketDesign = async (opts: { title?: string; role?: string; sessionId?: string; instruction?: string } = {}) => {
    if (!project) return
    const title = (opts.title ?? design?.title ?? draft).trim()
    const role = opts.role ?? design?.role ?? ticketRole
    if (!title) {
      setTicketHint(ticketCopy.emptyHint)
      requestAnimationFrame(() => ticketInputRef.current?.focus())
      return
    }
    if (design?.phase === 'designing' && !opts.sessionId) return
    const baselineIds = (state?.tickets ?? []).filter((ticket) => ticket.projectId === project.id).map((ticket) => ticket.id)
    const reuseSession = opts.sessionId ?? (design?.phase === 'failed' ? design.sessionId : undefined)
    setTicketHint('')
    setDesignSlow(false)
    setDesign({ phase: 'designing', title, role, startedAt: Date.now(), baselineIds, ...(reuseSession ? { sessionId: reuseSession } : {}) })
    const seedText = workflowAiSeedTextForProject('create', project, {
      taskTitle: title,
      assigneeRole: role || undefined,
      ...(opts.instruction ? { instruction: opts.instruction } : {}),
    })
    try {
      if (reuseSession) {
        const seeded = await command<{ ok: boolean }>({ op: 'platform.promptSession', input: { sessionId: reuseSession, text: seedText } })
        if (!seeded.ok || !seeded.result?.ok) throw new Error(seeded.error?.message ?? '设计会话没能启动')
        return
      }
      if (service?.newSession) {
        const workspaceForSession = project.workspaceId ?? workspaceId ?? service.defaultWorkspace?.()?.workspaceId
        if (!workspaceForSession) throw new Error('没有可用的工作区')
        const r = await startTask(service, workspaceForSession, undefined, `设计流程 · ${title}`, { seedText })
        if (r.seedResult && r.seedResult.ok === false) {
          setDesign((run) => (run ? { ...run, phase: 'failed', sessionId: r.sessionId, error: r.seedResult?.error } : run))
          return
        }
        setDesign((run) => (run ? { ...run, sessionId: r.sessionId } : run))
        return
      }
      // 平台不提供新建会话时，复用当前会话（同一项目 / 工作区上下文）。
      if (currentSessionId) {
        const seeded = await command<{ ok: boolean }>({ op: 'platform.promptSession', input: { sessionId: currentSessionId, text: seedText } })
        if (!seeded.ok || !seeded.result?.ok) throw new Error(seeded.error?.message ?? '设计会话没能启动')
        setDesign((run) => (run ? { ...run, sessionId: currentSessionId } : run))
        return
      }
      throw new Error('当前工作台不能新建会话')
    } catch (error) {
      setDesign((run) => (run ? { ...run, phase: 'failed', error: (error as Error).message || '设计会话没能启动' } : run))
    }
  }

  /** #161：流程页 AI 入口（设计 / 选流程 / 运行中调整），统一新开带 builder 的项目会话。 */
  const askAiForFlow = async (
    mode: Exclude<WorkflowAiMode, 'create'>,
    ctx: { templateName?: string; templateId?: string; revision?: number } = {},
  ) => {
    const workspaceForSession = project?.workspaceId ?? workspaceId ?? service?.defaultWorkspace?.()?.workspaceId
    if (!workspaceForSession) {
      setFlowAiError({ message: '没有可用的工作区，无法打开设计会话。', mode, ctx })
      return
    }
    setFlowAiError(null)
    const seedText = workflowAiSeedTextForProject(mode, project, {
      workspaceTitle: workspace?.title,
      candidateCount: workflows.length,
      ...(ctx.templateName ? { templateName: ctx.templateName } : {}),
      ...(ctx.templateId ? { templateId: ctx.templateId } : {}),
      ...(ctx.revision !== undefined ? { revision: ctx.revision } : {}),
    })
    const sessionTitle = mode === 'adjust'
      ? `调整流程 · ${ctx.templateName ?? project?.name ?? workspace?.title ?? ''}`
      : mode === 'choose'
        ? `选择流程 · ${project?.name ?? workspace?.title ?? ''}`
        : `设计流程 · ${project?.name ?? workspace?.title ?? '本工作区'}`
    try {
      if (service?.newSession) {
        const r = await startTask(service, workspaceForSession, undefined, sessionTitle, { seedText })
        if (r.seedResult && r.seedResult.ok === false) {
          setFlowAiError({
            message: `会话已经建好，但初始说明没有发出去：${r.seedResult.error ?? '请打开会话后告诉我你的调整'}`,
            mode,
            ctx,
          })
        }
        return
      }
      if (currentSessionId) {
        const seeded = await command<{ ok: boolean }>({ op: 'platform.promptSession', input: { sessionId: currentSessionId, text: seedText } })
        if (!seeded.ok || !seeded.result?.ok) throw new Error(seeded.error?.message ?? '初始说明没有发出去')
        service?.showSession?.(currentSessionId)
        return
      }
      setFlowAiError({ message: '当前工作台不能新建会话；打开一个会话后再试。', mode, ctx })
    } catch (error) {
      setFlowAiError({ message: (error as Error).message || '设计会话没能启动', mode, ctx })
    }
  }

  const submitTicketBar = () => {
    if (!project) return
    if (!draft.trim()) {
      if (!projectWorkflowReady) setTicketHint(ticketCopy.emptyHint)
      ticketInputRef.current?.focus()
      return
    }
    if (projectWorkflowReady) void createTicket()
    else void startTicketDesign()
  }
  const newTicketEnter = useEnterSubmit(() => submitTicketBar())
  const retryTicketDesign = () => {
    if (!design) return
    void startTicketDesign({ title: design.title, role: design.role, ...(design.sessionId ? { sessionId: design.sessionId } : {}) })
  }
  const modifyDesignDescription = () => {
    setDraft(design?.title ?? draft)
    setDesign(null)
    setDesignSlow(false)
    setTicketHint('')
    requestAnimationFrame(() => ticketInputRef.current?.focus())
  }

  const move = async (ticket: Ticket, to: string, skip?: { reason: string }) => {
    const r = await command<{ activity: { text: string } }>({
      op: 'ticket.move',
      input: { ticketId: ticket.id, to, actor: 'user', expectedVersion: ticket.version, ...(skip ? { skipRemaining: true, skipReason: skip.reason } : {}) },
    })
    if (!r.ok) {
      setError(`${ticket.title} → ${columnLabel(ticket.workflowSteps, to)}：${r.error?.message ?? '不允许'}`)
      return
    }
    setUndo({ ticketId: ticket.id, text: r.result?.activity?.text ?? `→ ${to}`, until: Date.now() + 5000 })
    await reload()
  }

  const moveWithSkipCheck = (ticket: Ticket, to: string) => {
    if (to === 'done') {
      const nodes = remainingSteps(ticket)
      if (nodes.length) {
        setSkipAsk({ ticket, to, nodes })
        return
      }
    }
    void move(ticket, to)
  }

  const confirmSkip = (reason: string) => {
    if (!skipAsk) return
    const { ticket, to } = skipAsk
    setSkipAsk(null)
    void move(ticket, to, { reason })
  }

  const runUndo = async () => {
    if (!undo) return
    const r = await command({ op: 'ticket.undo', input: { ticketId: undo.ticketId } })
    setUndo(null)
    if (!r.ok) return setError(r.error?.message ?? '撤销失败')
    await reload()
  }

  const saveSetup = async () => {
    if (!project) return
    const commands = setupDraft.split('\n').map((s) => s.trim()).filter(Boolean)
    const r = await command({ op: 'project.setSetup', input: { projectId: project.id, setupCommands: commands } })
    if (!r.ok) return setError(r.error?.message ?? '保存失败')
    setNotice('初始化命令已保存')
    await reload()
  }
  // 仓库绑定：worktree 从这里建。以前只能靠 main 调 alflow_set_project_repo，纯手动用户没有入口。
  const saveRepo = async () => {
    if (!project) return
    const r = await command({
      op: 'project.update',
      input: {
        id: project.id,
        repoPath: repoDraft.trim() || undefined,
        worktreesRoot: worktreesDraft.trim() || null,
        baseBranch: branchDraft.trim() || undefined,
      },
    })
    if (!r.ok) return setError(r.error?.message ?? '保存失败')
    setNotice('仓库与工作区存储位置已保存')
    await reload()
  }
  const migrateWorktrees = async () => {
    if (!project) return
    if (!window.confirm('会把当前已登记的工作区移动到配置的目录；跨卷时先完整复制并校验再删除源目录。请确认没有运行中的子代理。继续？')) return
    const saved = await command({
      op: 'project.update',
      input: {
        id: project.id,
        repoPath: repoDraft.trim() || undefined,
        worktreesRoot: worktreesDraft.trim() || null,
        baseBranch: branchDraft.trim() || undefined,
      },
    })
    if (!saved.ok) return setError(saved.error?.message ?? '保存存储位置失败')
    const r = await command<{
      moved: unknown[]
      repointed: unknown[]
      skipped: unknown[]
      failed: Array<{ error: string }>
    }>({ op: 'project.migrateWorktrees', input: { projectId: project.id } })
    if (!r.ok || !r.result) return setError(r.error?.message ?? '迁移工作区失败')
    await reload()
    if (r.result.failed.length) {
      setError(`工作区迁移完成，但有 ${r.result.failed.length} 个失败：${r.result.failed[0]!.error}`)
    } else {
      setNotice(`工作区迁移完成：移动 ${r.result.moved.length}，修正登记 ${r.result.repointed.length}，跳过 ${r.result.skipped.length}`)
    }
  }
  const addSecret = async () => {
    if (!project || !secretKey.trim() || !secretValue) return
    const r = await command<{ keys: string[] }>({ op: 'secrets.set', input: { projectId: project.id, values: { [secretKey.trim()]: secretValue } } })
    if (!r.ok) return setError(r.error?.message ?? '添加失败')
    setSecretKeys(r.result?.keys ?? [])
    setSecretKey('')
    setSecretValue('')
  }
  const removeSecret = async (key: string) => {
    if (!project) return
    const r = await command<{ keys: string[] }>({ op: 'secrets.set', input: { projectId: project.id, values: { [key]: null } } })
    if (!r.ok) return setError(r.error?.message ?? '删除失败')
    setSecretKeys(r.result?.keys ?? [])
  }

  const openExport = async () => {
    const r = await fetch('/api/alflow/export')
    const body = await readJsonResponse<{ ok?: boolean; revision?: number; state?: unknown; error?: { message: string } }>(r, '导出工作台数据')
    if (!body.ok) return setError(body.error?.message ?? '导出失败')
    setExportJson(JSON.stringify({ ok: true, revision: body.revision, state: body.state }, null, 2))
    setExportPath('')
    setDataModal('export')
  }

  const copyExport = async () => {
    const ok = await copyText(exportJson)
    setNotice(ok ? '已复制到剪贴板' : '复制失败：请在文本框里全选复制')
  }

  const saveExportFile = async () => {
    const r = await command<{ file: string; bytes: number }>({ op: 'store.exportFile', input: {} })
    if (!r.ok || !r.result) return setError(r.error?.message ?? '写入文件失败')
    setExportPath(r.result.file)
    setNotice(`已保存：${r.result.file}`)
  }

  // #161：空态 / 零可用流程项目导入模板时默认「设为默认」，导入完即可建票；仍是可取消的默认勾选。
  const openImportTemplate = () => {
    setDataText('')
    setImportedTemplateId('')
    setImportChoice({ register: true, setDefault: !projectWorkflowReady })
    setDataModal('importTemplate')
  }

  const submitImport = async () => {
    const raw = dataText.trim()
    if (!raw) return
    if (dataModal === 'importJson' && !window.confirm('导入会覆盖当前全部数据（项目 / 任务 / 活动 / 收件箱）。确定？')) return
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (e) {
      return setError(`JSON 解析失败：${(e as Error).message}`)
    }
    if (dataModal === 'importTemplate') {
      // 模板导入成功后再按勾选登记到项目 / 设默认（与工具层 alflow_import_workflow 同口径）。
      // 登记失败：弹窗保持打开、提示可去项目设置手动登记；已生成的 templateId 记下来，重试时不再重复导入。
      let templateId = importedTemplateId
      if (!templateId) {
        const r = await command<{ templateId?: string }>({
          op: 'workflow.import',
          input: {
            ...(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}),
            ...(project?.id ? { projectId: project.id } : {}),
            ...(!project?.id && (workspaceId ?? service?.defaultWorkspace?.()?.workspaceId)
              ? { workspaceId: workspaceId ?? service?.defaultWorkspace?.()?.workspaceId }
              : {}),
          },
        })
        if (!r.ok) return setError(r.error?.message ?? '导入失败')
        templateId = r.result?.templateId ?? ''
        setImportedTemplateId(templateId)
      }
      const registerInput = projectWorkflowsInput(project, templateId, importChoice)
      if (registerInput) {
        const r2 = await command({ op: 'project.workflows', input: registerInput })
        if (!r2.ok) {
          return setError(
            `模板已创建（${templateId}），但登记到项目失败：${r2.error?.message ?? '登记到项目失败'}。可到「项目设置 → 项目流程」手动登记。`,
          )
        }
        setDataModal(null)
        setDataText('')
        setImportedTemplateId('')
        await reload()
        setNotice(`已导入并登记到项目「${project?.name ?? ''}」`)
        return
      }
      setDataModal(null)
      setDataText('')
      setImportedTemplateId('')
      await reload()
      setNotice('已导入模板（未登记到项目）')
      return
    }
    const r = await command({ op: 'store.import', input: parsed })
    if (!r.ok) return setError(r.error?.message ?? '导入失败')
    setDataModal(null)
    setDataText('')
    await reload()
  }

  const takeSnapshot = async () => {
    const r = await command<SnapshotManifest>({ op: 'store.backup', input: {} })
    if (!r.ok || !r.result) return setError(r.error?.message ?? '备份失败')
    setNotice(`已存快照 ${r.result.id}（rev ${r.result.revision}，${r.result.tickets} 个任务）`)
    await reload()
  }

  const openSnapshots = async () => {
    const r = await command<SnapshotManifest[]>({ op: 'store.backups', input: {} })
    if (!r.ok || !r.result) return setError(r.error?.message ?? '读取快照失败')
    setSnapshots(r.result)
  }

  const restoreSnapshot = async (id: string) => {
    if (!window.confirm(`恢复会覆盖当前全部数据（恢复前自动留一份 pre-restore 快照）。确定恢复 ${id}？`)) return
    if (!window.confirm('二次确认：恢复后当前未进快照的改动会丢失。继续？')) return
    const r = await command<SnapshotManifest & { restoredRevision: number }>({ op: 'store.restore', input: { id, confirm: true } })
    if (!r.ok) return setError(r.error?.message ?? '恢复失败')
    setSnapshots(null)
    await reload()
  }

  // 菜单项：先收起菜单再执行。
  const fromMenu = (fn: () => unknown) => () => {
    setMenuOpen(false)
    void fn()
  }

  const loadFailureView = loadPhase === 'failed' && loadFailure ? loadFailureCopy(loadFailure) : null
  const loadingState = (
    <div role="status" aria-live="polite" style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
      <div style={{ fontSize: 15, fontWeight: 600 }}>正在加载工作台…</div>
      <div style={{ opacity: 0.6, fontSize: 12 }}>正在读取本地任务数据</div>
    </div>
  )
  const loadFailedState = loadFailureView ? (
    <div role="alert" aria-live="assertive" style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8, padding: 24, textAlign: 'center' }}>
      <div style={{ fontSize: 15, fontWeight: 600 }}>{loadFailureView.title}</div>
      <div style={{ opacity: 0.7, fontSize: 12, maxWidth: 420 }}>{loadFailureView.detail}</div>
      <div style={{ opacity: 0.55, fontSize: 11 }}>{loadFailureView.hint}</div>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 2 }}>
        <button type="button" style={primaryBtn} onClick={retryInitialLoad}>立即重试</button>
        <span style={{ opacity: 0.55, fontSize: 11 }}>{loadFailure?.retryable === false ? '每 5 秒自动重试' : '正在自动重试…'}</span>
      </div>
    </div>
  ) : null

  const emptyState = (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10 }}>
      {!currentSessionId ? (
        <>
          <div style={{ fontSize: 15, fontWeight: 600 }}>还没有打开会话</div>
          <div style={{ opacity: 0.6, fontSize: 12 }}>AlFlow 跟着会话所在的工作区走：在右侧选一个会话，或者新建一个。</div>
          <div style={{ display: 'flex', gap: 6 }}>
            {service?.newSession && (
              <button type="button" style={primaryBtn} disabled={creatingSession} onClick={openSessionPicker}>
                {creatingSession ? '新建中…' : '+ 新会话'}
              </button>
            )}
            {service?.newWorkspaceSession && (
              <button type="button" style={ghostBtn} disabled={creatingWorkspace} onClick={() => void startWorkspace()}>
                {creatingWorkspace ? '选择文件夹…' : '新建工作区…'}
              </button>
            )}
          </div>
        </>
      ) : !workspaceId ? (
        <>
          <div style={{ fontSize: 15, fontWeight: 600 }}>当前会话不在任何工作区里</div>
          <div style={{ opacity: 0.6, fontSize: 12 }}>先切换到某个工作区里的会话；未绑定工作区的同步项目不会冒充当前项目。</div>
          {service?.newWorkspaceSession && (
            <button type="button" style={primaryBtn} disabled={creatingWorkspace} onClick={() => void startWorkspace()}>
              {creatingWorkspace ? '正在选择文件夹…' : '新建工作区…'}
            </button>
          )}
        </>
      ) : (
        <>
          <div style={{ fontSize: 15, fontWeight: 600 }}>工作区「{workspace?.title ?? ''}」还没有 AlFlow 项目</div>
          <div style={{ opacity: 0.6, fontSize: 12 }}>项目绑定到这个工作区；切到别的会话时，面板会切到那个会话所在工作区的项目。</div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              style={primaryBtn}
              onClick={() => {
                setNewProject(workspace?.title ?? '')
                setNewProjectOpen(true)
              }}
            >
              新建项目
            </button>
            {service?.newSession && (
              <button type="button" style={ghostBtn} disabled={creatingSession} onClick={openSessionPicker}>
                {creatingSession ? '新建中…' : '+ 新会话'}
              </button>
            )}
          </div>
          {unboundProjects.length > 0 && (
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 2, fontSize: 12 }}>
              <span style={{ opacity: 0.65 }}>或绑定已有项目：</span>
              <select value={bindProjectId} onChange={(e) => setBindProjectId(e.target.value)} style={{ ...select, maxWidth: 220 }}>
                <option value="">选择一个未绑定项目</option>
                {unboundProjects.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
              <button type="button" style={ghostBtn} disabled={!bindProjectId} onClick={() => void bindExistingProject()}>
                绑定已有项目
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )

  const applyBusinessWidth = (pct: number) => {
    const body = rootRef.current?.closest('.dshWbBody') as HTMLElement | null
    if (!body) return
    const clamped = Math.min(92, Math.max(25, pct))
    body.style.setProperty('--workbench-business-width', `${clamped}%`)
    try {
      localStorage.setItem('alflow.businessWidth', String(clamped))
    } catch {
      // 隐私模式等拿不到 localStorage：只影响本次会话。
    }
  }
  useEffect(() => {
    const root = rootRef.current
    const aside = root?.closest('aside.dshWbBusiness') as HTMLElement | null
    if (!aside) return
    if (getComputedStyle(aside).position === 'static') aside.style.position = 'relative'
    const saved = Number(localStorage.getItem('alflow.businessWidth'))
    if (Number.isFinite(saved) && saved >= 25 && saved <= 92) applyBusinessWidth(saved)
    // 手柄挂在平台的面板容器上（不是我们的根节点：根节点 overflow:hidden 会把它裁掉）。
    const handle = document.createElement('div')
    handle.className = 'af-split'
    handle.setAttribute('role', 'separator')
    handle.setAttribute('aria-orientation', 'vertical')
    handle.title = '拖动调整工作台与右侧会话的宽度（双击恢复默认）'
    handle.style.cssText = 'position:absolute;top:0;right:0;width:7px;height:100%;cursor:col-resize;z-index:60'
    const body = root?.closest('.dshWbBody') as HTMLElement | null
    const down = (e: PointerEvent) => {
      e.preventDefault()
      if (!body) return
      const rect = body.getBoundingClientRect()
      document.body.style.cursor = 'col-resize'
      const move = (ev: PointerEvent) => applyBusinessWidth(((ev.clientX - rect.left) / rect.width) * 100)
      const up = () => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        document.body.style.cursor = ''
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
    }
    const dbl = () => {
      try {
        localStorage.removeItem('alflow.businessWidth')
      } catch {
        // ignore
      }
      applyBusinessWidth(68)
    }
    handle.addEventListener('pointerdown', down)
    handle.addEventListener('dblclick', dbl)
    aside.appendChild(handle)
    return () => {
      handle.removeEventListener('pointerdown', down)
      handle.removeEventListener('dblclick', dbl)
      handle.remove()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <TicketRefHandlersContext.Provider value={ticketRefHandlers}>
    <div ref={rootRef} className="af" style={{ display: 'flex', flexDirection: 'column', height: '100%', boxSizing: 'border-box', padding: 14, gap: 10, overflow: 'hidden', fontSize: 'var(--dsh-content-font-size, 14px)', fontFamily: 'var(--dsw-font-family, inherit)', position: 'relative' }}>
      {/* 主题层：全部取平台设计 token（跟随 Desktop 浅色 / 深色），token 不在时按系统深浅色兜底。
          DSH 深色由 body[data-ds-dark-theme] 驱动，同时保留 prefers-color-scheme 兜底；基础控件用 :where 零优先级对齐 DSH 圆角和配色，不干扰流程编辑器自定义样式。 */}
      <style>{`.af{--af-text:var(--dsw-alias-label-primary,#0f1115);--af-text-2:var(--dsw-alias-label-secondary,#61666b);--af-border:var(--dsw-alias-border-l3,rgba(127,127,127,.35));--af-border-soft:var(--dsw-alias-border-l2,rgba(127,127,127,.18));--af-surface:var(--dsw-alias-bg-layer-1,#fff);--af-surface-2:var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-2,#fff));--af-canvas:#f3f5f8;--af-accent-strong:#2f5fcc;--af-on-accent:#fff;--af-ok-soft:rgba(31,157,85,.11);--af-hover:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1));--af-accent:var(--dsw-alias-link,#4176e6);--af-accent-soft:rgba(65,118,230,.12);--af-danger:var(--dsw-alias-state-error-primary,#c0392b);--af-danger-soft:rgba(236,19,19,.1);--af-warn:var(--dsw-alias-state-warn-label,#d35400);--af-warn-soft:rgba(221,134,41,.14);--af-ok:var(--dsw-alias-state-success-primary,#1f9d55);--af-mask:var(--dsw-alias-bg-mask-2,rgba(0,0,0,.2));--af-shadow-soft:var(--dsw-elevation-soft,0 2px 10px rgba(0,0,0,.06));--af-radius-sm:var(--dsw-radius-sm,8px);--af-radius-md:var(--dsw-radius-md,12px);--af-radius-panel:var(--dsw-radius-panel,28px);color:var(--af-text)}
body[data-ds-dark-theme] .af{--af-text:var(--dsw-alias-label-primary,#f9fafb);--af-text-2:var(--dsw-alias-label-secondary,#cfd3d6);--af-border:var(--dsw-alias-border-l3,rgba(255,255,255,.16));--af-border-soft:var(--dsw-alias-border-l2,rgba(255,255,255,.12));--af-surface:var(--dsw-alias-bg-layer-1,#232324);--af-surface-2:var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-2,#2c2c2e));--af-canvas:#1b1c1f;--af-accent-strong:#7aaaff;--af-on-accent:#111722;--af-ok-soft:rgba(78,209,126,.14);--af-hover:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));--af-accent:var(--dsw-alias-link,#7aaaff);--af-accent-soft:rgba(122,170,255,.16);--af-danger:var(--dsw-alias-state-error-primary,#f25a5a);--af-danger-soft:rgba(242,90,90,.16);--af-warn:var(--dsw-alias-state-warn-label,#dd8629);--af-warn-soft:rgba(221,134,41,.18);--af-ok:var(--dsw-alias-state-success-primary,#4ed17e);--af-mask:var(--dsw-alias-bg-mask-2,rgba(0,0,0,.6))}
@media(prefers-color-scheme:dark){.af{--af-text:var(--dsw-alias-label-primary,#f9fafb);--af-text-2:var(--dsw-alias-label-secondary,#cfd3d6);--af-border:var(--dsw-alias-border-l3,rgba(255,255,255,.16));--af-border-soft:var(--dsw-alias-border-l2,rgba(255,255,255,.12));--af-surface:var(--dsw-alias-bg-layer-1,#232324);--af-surface-2:var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-2,#2c2c2e));--af-canvas:#1b1c1f;--af-accent-strong:#7aaaff;--af-on-accent:#111722;--af-ok-soft:rgba(78,209,126,.14);--af-hover:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));--af-accent:var(--dsw-alias-link,#7aaaff);--af-accent-soft:rgba(122,170,255,.16);--af-danger:var(--dsw-alias-state-error-primary,#f25a5a);--af-danger-soft:rgba(242,90,90,.16);--af-warn:var(--dsw-alias-state-warn-label,#dd8629);--af-warn-soft:rgba(221,134,41,.18);--af-ok:var(--dsw-alias-state-success-primary,#4ed17e);--af-mask:var(--dsw-alias-bg-mask-2,rgba(0,0,0,.6))}}
.af button,.af input,.af select,.af textarea{color:inherit}
:where(.af) :where(input:not([type=checkbox]):not([type=radio]):not([type=color]):not([type=file]),select){background:var(--af-surface-2);border:1px solid var(--af-border-soft);border-radius:var(--af-radius-sm);font-family:inherit;outline:none;transition:border-color .15s,background-color .15s}
:where(.af) :where(input:not([type=checkbox]):not([type=radio]):not([type=color]):not([type=file]):focus,select:focus){border-color:var(--af-accent)}
:where(.af) :where(input::placeholder,textarea::placeholder){color:var(--af-text-2);opacity:.62}
.af textarea:not(.af-flow-textarea):not(.af-composer-ta){min-height:44px;background:var(--af-surface-2);border:1px solid var(--af-border-soft);border-radius:var(--af-radius-sm);padding:8px 10px;line-height:1.55;font-family:inherit;outline:none;transition:border-color .15s,background-color .15s}
.af textarea:not(.af-flow-textarea):not(.af-composer-ta):focus{border-color:var(--af-accent)}
.dshWbBusiness .af .af-composer-ta,.af .af-composer-ta{min-height:32px;background:transparent;border:0;border-radius:0;padding:4px 0;resize:none;line-height:24px;outline:none}
:where(.af) :where(button){background:var(--af-surface-2);border:1px solid var(--af-border-soft);border-radius:var(--af-radius-sm);font-family:inherit;transition:background-color .15s,border-color .15s,opacity .15s}
:where(.af) :where(button:hover:not(:disabled)){background:var(--af-hover);border-color:var(--af-border)}
.af button:disabled{opacity:.5;cursor:not-allowed}
.af-hover:hover{background:var(--af-hover)}.af-tab:hover{background:var(--af-hover)}.af-split:hover{background:rgba(65,118,230,.18)}[data-focus-highlight]{outline:2px solid var(--af-accent)!important;outline-offset:2px;border-radius:8px}.af button:focus-visible,.af summary:focus-visible,.af a:focus-visible{outline:2px solid var(--af-accent);outline-offset:2px}@media(prefers-reduced-motion:reduce){[data-focus-highlight]{outline-offset:0}}`}</style>

      {/* ① 头部：项目上下文 + 搜索；低频操作收进「更多」。窄面板放不下时整体换行，「+ 新会话」和「⋯」不会被挤出去。 */}
      <header style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 34, flexShrink: 0, flexWrap: 'wrap', rowGap: 6 }}>
        <strong style={{ fontSize: 15 }}>AlFlow</strong>
        {workspaceProjects.length > 1 ? (
          <select
            value={project?.id ?? ''}
            onChange={(event) => chooseWorkspaceProject(event.target.value)}
            aria-label="当前项目"
            title="这个工作区绑定了多个 AlFlow 项目"
            style={{ ...select, maxWidth: 220, fontSize: 13 }}
          >
            {workspaceProjects.map((item) => (
              <option key={item.id} value={item.id}>{item.name}</option>
            ))}
          </select>
        ) : project ? (
          <>
            <strong
              style={{ fontSize: 14, maxWidth: 260, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              title={workspace ? `${project.name} · 工作区 ${workspace.path ?? workspace.title}` : project.name}
            >
              {project.name}
            </strong>
            {/* 项目跟工作区走之后项目名通常就是工作区名，一样时不重复显示 */}
            {workspace && workspace.title !== project.name && (
              <span style={{ opacity: 0.45, fontSize: 11, whiteSpace: 'nowrap' }} title={workspace.path}>
                {workspace.title}
              </span>
            )}
          </>
        ) : (
          <span style={{ opacity: 0.6, fontSize: 12 }}>
            {loadPhase === 'loading'
              ? '正在加载工作台…'
              : loadPhase === 'failed'
                ? '工作台连接中断'
                : workspace ? `工作区 ${workspace.title}` : currentSessionId ? '当前会话不在任何工作区里' : '还没有打开会话'}
          </span>
        )}
        <span style={{ flex: '1 1 0', minWidth: 8 }} />
        <input ref={searchRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索 ⌘K" style={{ ...input, width: 150 }} />
        <button
          type="button"
          style={{ ...primaryBtn, flexShrink: 0 }}
          disabled={creatingSession || !service?.newSession}
          onClick={openSessionPicker}
          title="新建一个会话（当前会话所在的工作区；没有会话时用默认工作区）：一个会话对应一个任务，会话会自己新建任务、派发、推进"
        >
          {creatingSession ? '新建中…' : '+ 新会话'}
        </button>
        <div ref={menuRef} style={{ position: 'relative', flexShrink: 0 }}>
          <button
            type="button"
            aria-label="更多"
            aria-expanded={menuOpen}
            title="更多：新建工作区、新建项目、导入导出、快照"
            onClick={() => setMenuOpen((v) => !v)}
            style={{ ...btn, width: 32, height: 32, padding: 0, lineHeight: '30px', textAlign: 'center', fontSize: 15 }}
          >
            ⋯
          </button>
          {menuOpen && (
            <div
              role="menu"
              style={{
                position: 'absolute',
                right: 0,
                top: 'calc(100% + 4px)',
                zIndex: 40,
                width: 196,
                padding: 4,
                background: 'var(--af-surface)',
                color: 'var(--af-text)',
                border: '1px solid var(--af-border)',
                borderRadius: 10,
                boxShadow: 'var(--af-shadow-soft)',
                display: 'flex',
                flexDirection: 'column',
              }}
            >
              <div style={{ fontSize: 10, opacity: 0.5, padding: '4px 8px 2px' }}>工作区</div>
              <MenuItem onClick={fromMenu(() => void startWorkspace())}>{creatingWorkspace ? '正在选择文件夹…' : '新建工作区…'}</MenuItem>
              <div style={{ borderTop: '1px solid rgba(127,127,127,0.2)', margin: '4px 0' }} />
              <div style={{ fontSize: 10, opacity: 0.5, padding: '4px 8px 2px' }}>项目</div>
              <MenuItem onClick={fromMenu(() => setNewProjectOpen(true))}>新建项目…</MenuItem>
              {workspaceId && project && (
                <MenuItem onClick={fromMenu(unbindCurrentProject)}>解除当前项目绑定…</MenuItem>
              )}
              <div style={{ borderTop: '1px solid rgba(127,127,127,0.2)', margin: '4px 0' }} />
              <div style={{ fontSize: 10, opacity: 0.5, padding: '4px 8px 2px' }}>数据</div>
              <MenuItem onClick={fromMenu(openImportTemplate)}>导入 workflow 模板…</MenuItem>
              <MenuItem onClick={fromMenu(openExport)}>导出 JSON</MenuItem>
              <MenuItem onClick={fromMenu(() => { setDataText(''); setDataModal('importJson') })}>导入 JSON…</MenuItem>
              <MenuItem onClick={fromMenu(takeSnapshot)}>快照备份</MenuItem>
              <MenuItem onClick={fromMenu(openSnapshots)}>快照恢复…</MenuItem>
              {WORKBENCH_VARIANT === 'oss' && (
                <>
                  <div style={{ borderTop: '1px solid rgba(127,127,127,0.2)', margin: '4px 0' }} />
                  <div style={{ fontSize: 10, opacity: 0.5, padding: '4px 8px 2px' }}>完整版</div>
                  <MenuItem onClick={fromMenu(() => void openHref('https://alflow.cn'))}>需要登录 / 跨设备协作？了解完整版…</MenuItem>
                </>
              )}
            </div>
          )}
        </div>
      </header>
      <UpdateStatusBar
        status={runtime?.autoUpdate}
        onRefresh={() => void pollRuntime()}
      />
      {/* #49：顶部只保留更新提示。运行恢复横幅、error / navNotice / notice 行全部移除；
          error 仍写事件账本（问题中心可查），副作用手动确认迁到任务详情页（EffectConfirmationPanel）。 */}
      {/* 新建项目：从「更多」或空态打开，不常驻占一行。 */}
      {newProjectOpen && (
        <div
          style={{
            display: 'flex',
            gap: 6,
            alignItems: 'center',
            flexWrap: 'wrap',
            flexShrink: 0,
            padding: '6px 8px',
            background: 'rgba(79,110,247,0.08)',
            borderRadius: 4,
          }}
        >
          <span style={{ fontSize: 12, fontWeight: 600 }}>新建项目</span>
          <input
            autoFocus
            value={newProject}
            placeholder="项目名"
            onChange={(e) => setNewProject(e.target.value)}
            {...newProjectEnter}
            style={{ ...input, width: 180 }}
          />
          <select value={templateId} onChange={(e) => setTemplateId(e.target.value)} style={select} aria-label="流程模板" title="可以先不选：建好项目后按你的任务让 AI 设计流程">
            <option value="">先不选流程（稍后让 AI 按任务设计）</option>
            {workflows.map((w) => (
              <option key={w.templateId} value={w.templateId}>
                {w.name || w.templateId}
              </option>
            ))}
          </select>
          <button type="button" style={primaryBtn} disabled={!newProject.trim()} onClick={() => void createProject()}>
            创建
          </button>
          <button
            type="button"
            style={ghostBtn}
            onClick={() => {
              setNewProjectOpen(false)
              setNewProject('')
            }}
          >
            取消
          </button>
        </div>
      )}

      {/* ② 工具栏：建票（主操作）。只在看板页出现。#161：无可用流程时按钮仍可用，走 AI 设计流程。 */}
      {project && tab === 'board' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flexShrink: 0 }}>
          <style>{DESIGN_CSS}</style>
          {design?.phase === 'designing' ? (
            <>
              <div
                role="status"
                aria-live="polite"
                aria-busy="true"
                style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap', padding: '10px 12px', border: '1px solid var(--af-border-soft)', borderRadius: 10, background: 'var(--af-accent-soft)' }}
              >
                <span className="af-design-spinner" aria-hidden="true" />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: '1 1 220px' }}>
                  <strong style={{ fontSize: 13 }}>AI 正在设计流程并创建任务…</strong>
                  <span style={{ fontSize: 12, lineHeight: 1.5, color: 'var(--af-text-2)', overflowWrap: 'anywhere' }} title={design.title}>
                    {designSlow
                      ? '仍在设计，可以打开会话查看进度'
                      : `按「${design.title.length > 80 ? `${design.title.slice(0, 80)}…` : design.title}」设计 · 你可以先做别的，完成后任务会自动出现。`}
                  </span>
                </div>
                {design.sessionId && service?.showSession && (
                  <button type="button" style={{ ...ghostBtn, fontSize: 12 }} onClick={() => service.showSession?.(design.sessionId!)}>
                    查看设计会话
                  </button>
                )}
              </div>
              <div className="af-design-progress" aria-hidden="true" />
            </>
          ) : design?.phase === 'failed' ? (
            <div
              role="alert"
              style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap', padding: '10px 12px', border: '1px solid var(--af-border-soft)', borderRadius: 10, background: 'var(--af-danger-soft)' }}
            >
              <span aria-hidden="true" style={{ flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 17, height: 17, borderRadius: '50%', background: 'var(--af-danger)', color: 'var(--af-surface)', fontSize: 12, fontWeight: 700 }}>
                !
              </span>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: '1 1 220px' }}>
                <strong style={{ fontSize: 13 }}>这次没建成，你的任务描述还在。</strong>
                <span style={{ fontSize: 12, lineHeight: 1.5, color: 'var(--af-text-2)', overflowWrap: 'anywhere' }} title={design.error}>
                  任务：「{design.title}」。设计会话没能启动。按原描述再试一次，不会重复创建任务。
                </span>
              </div>
              <button type="button" style={{ ...aiCta, fontSize: 12 }} onClick={retryTicketDesign}>
                重试
              </button>
              <button type="button" style={{ ...ghostBtn, fontSize: 12 }} onClick={modifyDesignDescription}>
                修改描述
              </button>
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <input
                  ref={ticketInputRef}
                  value={draft}
                  placeholder={ticketCopy.placeholder}
                  disabled={!project}
                  aria-label={projectWorkflowReady ? '新任务标题' : '任务描述'}
                  aria-invalid={ticketHint ? true : undefined}
                  aria-describedby={projectWorkflowReady ? undefined : 'af-ticket-help af-ticket-hint'}
                  onChange={(e) => {
                    setDraft(e.target.value)
                    if (ticketHint) setTicketHint('')
                  }}
                  {...newTicketEnter}
                  style={{ ...input, flex: '1 1 180px', minWidth: 140, borderRadius: 10, padding: '6px 12px' }}
                />
                <select value={ticketRole} onChange={(e) => setTicketRole(e.target.value)} style={select} title="新任务的负责角色；留空按流程入口节点自动分配" aria-label="新任务角色">
                  <option value="">角色：自动</option>
                  {roles.map((r) => (
                    <option key={r.role} value={r.role}>
                      {r.label}
                    </option>
                  ))}
                </select>
                {projectWorkflowReady && ticketWorkflowOptions.length > 1 && (
                  <select
                    value={ticketWorkflowId}
                    onChange={(e) => setTicketWorkflowPick(e.target.value)}
                    style={select}
                    title="新任务用哪套流程；缺省用项目默认流程"
                    aria-label="新任务流程"
                  >
                    {ticketWorkflowOptions.map((id) => (
                      <option key={id} value={id}>
                        {workflows.find((w) => w.templateId === id)?.name || id}{id === project.defaultWorkflowId ? '（默认）' : ''}
                      </option>
                    ))}
                  </select>
                )}
                <button type="button" style={projectWorkflowReady ? primaryBtn : aiCta} onClick={submitTicketBar}>
                  {!projectWorkflowReady && <SparkIcon size={14} />}
                  {ticketCopy.cta}
                </button>
              </div>
              {!projectWorkflowReady && (
                <>
                  <p id="af-ticket-help" style={{ margin: 0, fontSize: 12, lineHeight: 1.55, color: 'var(--af-text-2)' }}>
                    {ticketCopy.helper}
                  </p>
                  <p
                    id="af-ticket-hint"
                    role="status"
                    hidden={!ticketHint}
                    style={{ margin: 0, fontSize: 12, lineHeight: 1.55, color: 'var(--af-text-2)' }}
                  >
                    {ticketHint || ticketCopy.emptyHint}
                  </p>
                </>
              )}
            </>
          )}
        </div>
      )}

      {/* tab：视图切换；归档开关只属于看板。 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
        <div style={{ display: 'inline-flex', gap: 2, padding: 3, background: 'var(--af-surface-2)', border: '1px solid var(--af-border-soft)', borderRadius: 10 }}>
          {WORKBENCH_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              className="af-tab"
              aria-pressed={tab === t.id}
              onClick={() => {
                // #16 E6：看板 / 收件箱两个 tab 走 ui.navigate；当前 tab 点击不发请求。
                if (tab === t.id) return
                if (t.id === 'board' || t.id === 'inbox') {
                  void navigateFromUi({ action: t.id === 'board' ? 'open_board' : 'open_inbox' })
                  return
                }
                setTab(t.id)
              }}
              style={{
                ...btn,
                border: 'none',
                borderRadius: 7,
                padding: '4px 11px',
                background: tab === t.id ? 'var(--af-accent-soft)' : 'transparent',
                color: tab === t.id ? 'var(--af-accent)' : 'var(--af-text-2)',
                fontWeight: tab === t.id ? 600 : 400,
              }}
            >
              {t.label}
              {t.id === 'inbox' && userInboxUnread > 0 && (
                <span style={{ marginLeft: 4, fontSize: 10, background: '#c0392b', color: '#fff', borderRadius: 8, padding: '0 5px', lineHeight: '14px', display: 'inline-block' }}>{userInboxUnread > 99 ? '99+' : userInboxUnread}</span>
              )}
            </button>
          ))}
        </div>
        <span style={{ flex: 1 }} />
        {tab === 'board' && project && (
          <>
            <label style={{ fontSize: 12, opacity: 0.75, display: 'flex', alignItems: 'center', gap: 5 }}>
              <input type="checkbox" checked={showSubtasks} onChange={(e) => changeShowSubtasks(e.target.checked)} />
              显示子任务
            </label>
            <label style={{ fontSize: 12, opacity: 0.75, display: 'flex', alignItems: 'center', gap: 5 }}>
              <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
              显示归档
            </label>
          </>
        )}
      </div>

      {/* ③ 内容区 */}
      {loadPhase === 'loading' ? loadingState : loadPhase === 'failed' ? loadFailedState : tab === 'flow' ? (
        <WorkflowEditor
          workflows={workflows}
          roles={roles}
          project={project}
          workspaceId={workspaceId ?? service?.defaultWorkspace?.()?.workspaceId}
          workflowId={resolveFlowTemplateId(project, workflows)}
          actorSessionId={currentSessionId || service?.currentSession() || undefined}
          aiIntervention={state?.settings?.aiIntervention}
          tickets={allTickets}
          loading={scopeSwitching}
          onChanged={reload}
          onError={setError}
          onAskAi={(mode, ctx) => void askAiForFlow(mode, ctx)}
          aiError={flowAiError?.message}
          onRetryAi={() => {
            if (flowAiError) void askAiForFlow(flowAiError.mode, flowAiError.ctx)
          }}
          onImportTemplate={openImportTemplate}
          onOpenTicket={openTicketFromUi}
        />
      ) : tab === 'inbox' ? (
        <InboxPanel
          inbox={userInbox}
          projectNames={projectNames}
          onChanged={reload}
          onError={setError}
          onOpenTicket={openTicketFromUi}
          highlight={highlightEvent}
          filter={inboxFilter}
          onFilterChange={setInboxFilter}
        />
      ) : tab === 'roles' ? (
        <RolesPanel roles={roles} projectTypes={projectTypes} onChanged={reloadRoles} onError={setError} />
      ) : tab === 'automation' ? (
        project ? (
          <AutomationPanel project={project} workflows={workflows} onChanged={reload} onError={setError} />
        ) : (
          emptyState
        )
      ) : tab === 'env' && !project ? (
        emptyState
      ) : tab === 'env' ? (
        project ? (
          <div
            style={{
              flex: 1,
              minHeight: 0,
              minWidth: 0,
              overflow: 'auto',
              paddingRight: 4,
              paddingBottom: 24,
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '16px 24px', alignContent: 'flex-start' }}>

              <Section title="仓库" hint="任务工作区从这里创建；基线分支留空时使用仓库当前分支" style={{ flex: '1 1 260px' }}>
                <input value={repoDraft} onChange={(e) => setRepoDraft(e.target.value)} placeholder="/abs/path/to/repo" style={{ ...input, ...mono, width: '100%' }} />
                <div style={{ display: 'flex', gap: 4, marginTop: 4 }}>
                  <input value={branchDraft} onChange={(e) => setBranchDraft(e.target.value)} placeholder="基线分支" style={{ ...input, ...mono, flex: 1, minWidth: 0 }} />
                  <button type="button" style={btn} onClick={() => void saveRepo()}>
                    保存
                  </button>
                </div>
              </Section>

              <Section
                title="Worktree 存储位置"
                hint="项目级绝对路径；留空使用 Workbench 默认目录。实际目录为 <这里>/<projectId>/t-<编号>"
                style={{ flex: '1 1 320px' }}
              >
                <input
                  value={worktreesDraft}
                  onChange={(e) => setWorktreesDraft(e.target.value)}
                  placeholder="/Volumes/Mac DS - Data/Dev/项目/.dsh-worktrees/alflow-workbench"
                  style={{ ...input, ...mono, width: '100%' }}
                />
                <div style={{ display: 'flex', gap: 4, marginTop: 4 }}>
                  <button type="button" style={btn} onClick={() => void saveRepo()}>
                    保存位置
                  </button>
                  <button type="button" style={btn} onClick={() => void migrateWorktrees()}>
                    迁移现有工作区
                  </button>
                </div>
              </Section>

              <Section title="环境初始化命令" hint="每行一条，在任务工作区里依次执行并留痕；会话和面板都会按这个顺序准备环境" style={{ flex: '1 1 260px' }}>
                <textarea
                  value={setupDraft}
                  onChange={(e) => setSetupDraft(e.target.value)}
                  rows={3}
                  placeholder="npm install"
                  style={{ width: '100%', fontSize: 12, padding: '4px 6px', boxSizing: 'border-box', ...mono, resize: 'vertical' }}
                />
                <div style={{ marginTop: 4 }}>
                  <button type="button" style={btn} onClick={() => void saveSetup()}>
                    保存
                  </button>
                </div>
              </Section>

              <Section title="项目密钥" hint="写入任务工作区的 .env 和初始化命令环境；只显示名称" style={{ flex: '1 1 260px' }}>
                <div style={{ display: 'flex', gap: 4 }}>
                  <input value={secretKey} placeholder="KEY" onChange={(e) => setSecretKey(e.target.value)} style={{ ...input, ...mono, width: 120 }} />
                  <input value={secretValue} placeholder="value" type="password" onChange={(e) => setSecretValue(e.target.value)} style={{ ...input, flex: 1, minWidth: 0 }} />
                  <button type="button" style={btn} onClick={() => void addSecret()} disabled={!secretKey.trim() || !secretValue}>
                    添加
                  </button>
                </div>
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 6 }}>
                  {secretKeys.map((k) => (
                    <span key={k} style={{ border: '1px solid rgba(127,127,127,0.3)', borderRadius: 3, padding: '1px 6px', fontSize: 11, ...mono }}>
                      {k}
                      <button type="button" style={{ border: 'none', background: 'transparent', color: 'var(--af-danger)', padding: '0 0 0 6px', cursor: 'pointer' }} onClick={() => void removeSecret(k)} title="删除">
                        ×
                      </button>
                    </span>
                  ))}
                  {secretKeys.length === 0 && <span style={{ opacity: 0.4, fontSize: 11 }}>还没有 secret</span>}
                </div>
                {secretAudit.length > 0 && (
                  <div style={{ marginTop: 6, fontSize: 10, opacity: 0.55 }}>
                    最近变更：
                    {secretAudit.map((a) => (
                      <div key={a.id}>
                        {new Date(a.at).toLocaleTimeString()} {a.actor} · {a.text}
                      </div>
                    ))}
                  </div>
                )}
              </Section>
            </div>

            <div style={{ marginTop: 18, minWidth: 0 }}>
              <ProjectWorkflowsSection
                key={project.id}
                project={project}
                workflows={workflows}
                tickets={allTickets}
                onChanged={reload}
                onNotice={setNotice}
                onError={setError}
              />
            </div>

            <div style={{ marginTop: 18, minWidth: 0 }}>
              <EnvTemplatePanel projectId={project.id} template={project.envTemplate} onChanged={reload} onError={setError} />
            </div>

            <div style={{ marginTop: 18, minWidth: 0 }}>
              <DeliveryConfigPanel projectId={project.id} config={project.delivery} onChanged={reload} onError={setError} />
            </div>

            <div style={{ marginTop: 18, minWidth: 0 }}>
              <DiskPanel projectId={project.id} projects={projects} settings={state?.settings} onChanged={reload} onError={setError} />
            </div>
          </div>
        ) : (
          emptyState
        )
      ) : !project ? (
        emptyState
      ) : selected ? (
        // 任务详情占满整个工作台（之前是看板旁边 320px 的抽屉）；「← 返回」或 Esc 回看板。
        <Detail
          ticket={selected}
          project={project}
          workflows={workflows}
          roleLabel={roleLabel}
          userTodos={userInbox}
          activities={activities}
          service={service}
          onChanged={reload}
          onClose={() => setOpenTicket('')}
          onError={setError}
          runtime={runtime}
          onRuntimeChanged={() => {
            void reloadRuntime()
            void reload()
          }}
          // #85：详情页子任务清单必须取不受搜索词过滤的全量项目票（子任务自己过滤 archived）。
          relatedTickets={allTickets}
          // #131：父任务「待你回复」单条入口只数子任务 user.question；点击切到收件箱「待你回复」筛选。
          onOpenPendingReplies={() => {
            setInboxFilter('reply')
            setTab('inbox')
          }}
          onOpenTicket={openTicketFromUi}
          roundFocus={roundFocus}
          focusRequest={detailFocus}
        />
      ) : (
        <div style={{ flex: 1, minHeight: 0 }}>
          {tab === 'board' && project && design?.phase === 'designing' ? (
            <div className="af-design-skeleton" aria-hidden="true">
              {[0, 1, 2].map((i) => (
                <div key={i} className="af-design-skel-col">
                  <span className="af-design-skel-title" />
                  <span className="af-design-skel-card" />
                </div>
              ))}
            </div>
          ) : (
          <div style={{ height: '100%', minHeight: 0, overflow: 'auto' }}>
            <Kanban
              tickets={tickets}
              // #85：子任务进度摘要 / 状态标签 hover 清单按全量项目票派生，不受搜索词过滤（展示仍看 tickets）。
              allTickets={allTickets}
              workflows={workflows}
              project={project}
              selectedId={openTicket}
              onSelect={openTicketFromUi}
              highlight={highlightTicket}
              viewRequest={boardViewRequest}
              showSubtasks={showSubtasks}
              revealSubtasks={query.trim() !== ''}
              designFailed={design?.phase === 'failed'}
              onMove={moveWithSkipCheck}
              unreadByTicket={unreadByTicket}
              unreadInbox={[]}
              roleLabel={roleLabel}
              live={live}
              executionStatuses={executionStatuses}
              // 运行行不再直接跳子代理会话（未绑定会话留在主视图会触发 DSH 退出工作台），改为打开任务详情。
              onOpenSession={undefined}
            />
          </div>
          )}
        </div>
      )}

      {dataModal && (
        <div
          role="dialog"
          aria-label={dataModal === 'export' ? '导出 JSON' : '导入 JSON'}
          onClick={() => setDataModal(null)}
          style={{ position: 'absolute', inset: 0, background: 'var(--af-mask)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50 }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{ background: 'var(--af-surface)', color: 'var(--af-text)', border: '1px solid var(--af-border)', borderRadius: 6, padding: 14, width: 560, maxWidth: '94%', maxHeight: '80%', display: 'flex', flexDirection: 'column', gap: 8 }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong>{dataModal === 'export' ? '导出 JSON' : dataModal === 'importTemplate' ? '导入 workflow 模板' : '导入整档 JSON'}</strong>
              <button type="button" style={ghostBtn} onClick={() => setDataModal(null)}>
                关闭
              </button>
            </div>
            <div style={{ fontSize: 11, opacity: 0.6 }}>
              {dataModal === 'export'
                ? '整档（含 revision）。复制后粘贴到别处保存，或写入数据目录 exports/。'
                : dataModal === 'importTemplate'
                  ? '粘贴模板 JSON（templateId / name / steps / edges）'
                  : '粘贴之前导出的整档 JSON；导入会覆盖当前全部数据。'}
            </div>
            <textarea
              readOnly={dataModal === 'export'}
              value={dataModal === 'export' ? exportJson : dataText}
              onChange={(e) => {
                setDataText(e.target.value)
                // L-4：登记失败后若改了模板 JSON，重试重新导入新内容，不再只重试登记旧模板。
                if (dataModal === 'importTemplate' && importedTemplateId) setImportedTemplateId('')
              }}
              placeholder={dataModal === 'export' ? '' : '{ ... }'}
              spellCheck={false}
              style={{ width: '100%', height: 260, fontSize: 11, padding: 6, boxSizing: 'border-box', ...mono, resize: 'vertical' }}
            />
            {exportPath && <div style={{ fontSize: 11, ...mono, overflowWrap: 'anywhere' }}>已写入：{exportPath}</div>}
            {dataModal === 'importTemplate' && project && (
              <TemplateRegisterChecks choice={importChoice} onChange={setImportChoice} />
            )}
            <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', alignItems: 'center' }}>
              {dataModal === 'export' ? (
                <>
                  <button type="button" style={btn} onClick={() => void copyExport()}>
                    复制
                  </button>
                  <button type="button" style={primaryBtn} onClick={() => void saveExportFile()}>
                    保存到数据目录
                  </button>
                </>
              ) : (
                <>
                  <button type="button" style={ghostBtn} onClick={() => setDataModal(null)}>
                    取消
                  </button>
                  <button type="button" style={primaryBtn} disabled={!dataText.trim()} onClick={() => void submitImport()}>
                    导入
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {snapshots && (
        <div
          role="dialog"
          aria-label="快照"
          onClick={() => setSnapshots(null)}
          style={{ position: 'absolute', inset: 0, background: 'var(--af-mask)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50 }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{ background: 'var(--af-surface)', color: 'var(--af-text)', border: '1px solid var(--af-border)', borderRadius: 6, padding: 14, width: 480, maxHeight: '70%', overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong>快照</strong>
              <button type="button" style={ghostBtn} onClick={() => setSnapshots(null)}>
                关闭
              </button>
            </div>
            {snapshots.length === 0 && <div style={{ opacity: 0.6 }}>还没有快照</div>}
            {snapshots.map((b) => (
              <div key={b.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0', borderTop: '1px solid rgba(127,127,127,0.2)', fontSize: 12 }}>
                <span style={mono}>{b.id}</span>
                <span style={{ opacity: 0.7 }}>
                  rev {b.revision} · {b.tickets} 个任务
                </span>
                {b.label && <span style={{ opacity: 0.6 }}>[{b.label}]</span>}
                <button type="button" style={{ ...btn, marginLeft: 'auto' }} onClick={() => void restoreSnapshot(b.id)}>
                  恢复
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {undo && (
        <div
          role="status"
          style={{ position: 'absolute', bottom: 14, left: '50%', transform: 'translateX(-50%)', background: '#2c3e50', color: '#fff', padding: '6px 12px', borderRadius: 4, fontSize: 12, display: 'flex', gap: 10, alignItems: 'center', zIndex: 45 }}
        >
          <span>{undo.text}</span>
          <button type="button" style={{ ...btn, background: 'transparent', color: '#fff', border: '1px solid rgba(255,255,255,0.5)' }} onClick={() => void runUndo()}>
            撤销
          </button>
        </div>
      )}
      {WORKBENCH_VARIANT === 'oss' && (
        <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6, fontSize: 11, opacity: 0.8 }}>
          <span>需要登录 / 跨设备协作？</span>
          <button
            type="button"
            onClick={() => void openHref('https://alflow.cn')}
            style={{ background: 'transparent', border: 0, padding: 0, color: 'var(--af-accent)', cursor: 'pointer', fontSize: 11, textDecoration: 'underline' }}
          >
            使用完整版 → alflow.cn
          </button>
        </div>
      )}
      <SkipRemainingDialog
        ask={skipAsk ? { to: skipAsk.to, nodes: skipAsk.nodes } : null}
        onConfirm={confirmSkip}
        onCancel={() => setSkipAsk(null)}
      />
      <ModelPickerDialog
        open={sessionPickerOpen}
        onConfirm={(model, sessionTitle) => {
          setSessionPickerOpen(false)
          void createSessionWithModel(model, sessionTitle)
        }}
        onCancel={() => setSessionPickerOpen(false)}
        busy={creatingSession}
      />
    </div>
    </TicketRefHandlersContext.Provider>
  )
}
