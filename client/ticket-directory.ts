// #164 任务引用目录：跨项目未归档票的一次性内存索引。
//
// 工作台面板的 board 状态只带当前项目的票（Host 为了首屏体积按 projectId 裁剪），
// 所以「多项目同号 → 候选」需要把其它项目的票也读进内存：每个项目只批量读一次
// （按项目缓存，不随轮询重复拉取，更不按链接 / hover 请求）。
// 聊天区在面板未挂载时由 ensureTicketDirectory() 走同一套批量读取并缓存。
//
// 这里只读数据 + 维护订阅，不发起任何写操作。

import { command, fetchState, type Project, type StateResponse, type Ticket } from './api'
import { buildTicketIndex, type TicketRefIndex } from './ticket-refs'

export type TicketDirectoryStatus = 'empty' | 'loading' | 'ready' | 'error'

export interface TicketDirectorySnapshot {
  index: TicketRefIndex
  roleLabels: Record<string, string>
  status: TicketDirectoryStatus
  /** 面板当前项目；聊天区无面板时按当前工作区推断。 */
  currentProjectId?: string
  workspaceId?: string
  /** 已知收件箱事件 id（随项目批量 state 带回）：DSH 侧 inbox 链接的存在性守卫，不逐链接请求。 */
  inboxEventIds: ReadonlySet<string>
}

/** 面板 revision 变化后，其它项目索引的刷新节流。 */
export const OTHER_PROJECT_REFRESH_MS = 5_000
/** 其它项目读取失败后的重试间隔（下一次面板 state 到达时生效）。 */
export const OTHER_PROJECT_RETRY_MS = 15_000

const TEST_INBOX_KEY = '__ticket-ref-tests__'

const ticketsByProject = new Map<string, Ticket[]>()
const inboxByProject = new Map<string, Set<string>>()
let projectsState: Project[] = []
let panelCurrentProjectId: string | undefined
let workspaceId: string | undefined
let roleLabels: Record<string, string> = {}
let status: TicketDirectoryStatus = 'empty'
let snapshot: TicketDirectorySnapshot = {
  index: buildTicketIndex([], [], undefined),
  roleLabels: {},
  status,
  inboxEventIds: new Set(),
}
let loading: Promise<void> | undefined
let generation = 0
let lastRevision: number | undefined
let otherFetchedAt = 0
let otherFetchInFlight: Promise<void> | undefined
const listeners = new Set<() => void>()

function inboxIdsOf(inbox: ReadonlyArray<{ id?: unknown }> | undefined): Set<string> {
  const ids = new Set<string>()
  for (const event of inbox ?? []) {
    if (typeof event?.id === 'string' && event.id) ids.add(event.id)
  }
  return ids
}

function effectiveCurrentProjectId(): string | undefined {
  if (panelCurrentProjectId) return panelCurrentProjectId
  if (!workspaceId) return undefined
  return projectsState.find((project) => !project.archived && project.workspaceId === workspaceId)?.id
}

function rebuild(nextStatus: TicketDirectoryStatus = status): void {
  status = nextStatus
  const currentProjectId = effectiveCurrentProjectId()
  const projects = projectsState.map(({ id, name, archived, workspaceId: ws }) => ({ id, name, archived, workspaceId: ws }))
  const tickets = Array.from(ticketsByProject.values()).flat()
  const inboxEventIds = new Set<string>()
  for (const ids of inboxByProject.values()) {
    for (const id of ids) inboxEventIds.add(id)
  }
  snapshot = {
    index: buildTicketIndex(tickets, projects, currentProjectId),
    roleLabels,
    status,
    inboxEventIds,
    ...(currentProjectId ? { currentProjectId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  }
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // 订阅者渲染失败不能影响目录更新。
    }
  }
}

export function getTicketDirectorySnapshot(): TicketDirectorySnapshot {
  return snapshot
}

export function subscribeTicketDirectory(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 面板发布当前状态：当前项目的票实时覆盖；其它项目每个只批量读一次。 */
export function publishWorkbenchState(
  state: StateResponse['state'] | undefined,
  currentProjectId: string | undefined,
  labels: Record<string, string>,
  revision?: number,
): void {
  if (!state) return
  const nextProjects = state.projects ?? []
  const projectIds = new Set(nextProjects.map((project) => project.id))
  const knownProjectsChanged =
    nextProjects.length !== projectsState.length
    || nextProjects.some((project, index) => project.id !== projectsState[index]?.id || project.archived !== projectsState[index]?.archived || project.workspaceId !== projectsState[index]?.workspaceId)
  const revisionChanged = revision !== undefined && lastRevision !== undefined && revision !== lastRevision
  if (revision !== undefined) lastRevision = revision
  projectsState = nextProjects
  // 项目被删除 / 归档后清掉缓存；归档项目的票也不再参与候选。
  for (const id of Array.from(ticketsByProject.keys())) {
    if (!projectIds.has(id)) ticketsByProject.delete(id)
  }
  for (const id of Array.from(inboxByProject.keys())) {
    if (id !== TEST_INBOX_KEY && !projectIds.has(id)) inboxByProject.delete(id)
  }
  roleLabels = labels
  panelCurrentProjectId = currentProjectId
  if (currentProjectId) {
    ticketsByProject.set(currentProjectId, state.tickets ?? [])
    inboxByProject.set(currentProjectId, inboxIdsOf(state.inbox))
  }
  rebuild('ready')
  // N1：项目集合变化立即补齐；revision 变化（其它项目可能改票 / 归档）按节流刷新；失败项目按重试间隔重试。
  if (knownProjectsChanged) void fetchOtherProjects({ force: true })
  else if (revisionChanged && Date.now() - otherFetchedAt >= OTHER_PROJECT_REFRESH_MS) void fetchOtherProjects({ refreshAll: true })
  else void fetchOtherProjects()
}

/**
 * 补齐 / 刷新其它未归档项目的票（按项目批量；失败不影响当前项目）。
 * 空项目也记录为空数组，避免反复请求；失败不留空占位，下一轮按重试间隔再试。
 */
async function fetchOtherProjects(options: { refreshAll?: boolean; force?: boolean } = {}): Promise<void> {
  if (otherFetchInFlight) return otherFetchInFlight
  if (!options.refreshAll && !options.force && Date.now() - otherFetchedAt < OTHER_PROJECT_RETRY_MS) return
  const current = panelCurrentProjectId
  const targets = projectsState.filter((project) => (
    !project.archived
    && project.id !== current
    && (options.refreshAll || !ticketsByProject.has(project.id))
  ))
  if (targets.length === 0) return
  otherFetchedAt = Date.now()
  otherFetchInFlight = (async () => {
    await Promise.all(targets.map(async (project) => {
      // 先占位，防止并发的 publish 重复请求同一项目。
      if (!ticketsByProject.has(project.id)) ticketsByProject.set(project.id, [])
      try {
        const response = await fetchState({ projectId: project.id })
        if (projectsState.some((item) => item.id === project.id && !item.archived)) {
          if (response.state?.tickets) ticketsByProject.set(project.id, response.state.tickets)
          inboxByProject.set(project.id, inboxIdsOf(response.state?.inbox))
        }
      } catch {
        // 其它项目读不到时不显示假候选；不保留失败占位，下一轮面板 state 到达后再试。
        ticketsByProject.delete(project.id)
        inboxByProject.delete(project.id)
      }
    }))
    rebuild('ready')
  })().finally(() => {
    otherFetchInFlight = undefined
  })
  return otherFetchInFlight
}

/**
 * 聊天区 / 卡片渲染前的兜底批量读取：一次 state 取项目目录 + 每个项目一次 board 读取（含 roles）。
 * 面板已经发布过数据时直接复用缓存。
 */
export function ensureTicketDirectory(): Promise<void> {
  if (status === 'ready' && projectsState.length > 0) {
    // N1：失败过的项目不长期缓存空结果；聊天区也有机会按重试间隔补读。
    const missing = projectsState.some((project) => !project.archived && !ticketsByProject.has(project.id))
    if (!missing || Date.now() - otherFetchedAt < OTHER_PROJECT_RETRY_MS) return Promise.resolve()
    return fetchOtherProjects({ force: true })
  }
  if (loading) return loading
  const myGeneration = ++generation
  rebuild('loading')
  loading = (async () => {
    try {
      const stateResponse = await fetchState({})
      const projects = stateResponse.state?.projects ?? []
      if (projectsState.length === 0) projectsState = projects
      try {
        const roles = await command<{ roles?: Array<{ role: string; label: string }> }>({ op: 'roles.list', input: {} })
        if (roles.ok && roles.result?.roles && Object.keys(roleLabels).length === 0) {
          roleLabels = Object.fromEntries(roles.result.roles.map((role) => [role.role, role.label]))
        }
      } catch {
        // 角色显示名缺失时回退原始 role id。
      }
      const pending = projects.filter((project) => !project.archived && !ticketsByProject.has(project.id))
      await Promise.all(pending.map(async (project) => {
        ticketsByProject.set(project.id, [])
        try {
          const response = await fetchState({ projectId: project.id })
          if (response.state?.tickets) ticketsByProject.set(project.id, response.state.tickets)
          inboxByProject.set(project.id, inboxIdsOf(response.state?.inbox))
        } catch {
          // 单个项目失败不阻塞其它项目；不保留失败占位，下一次补齐时重试。
          ticketsByProject.delete(project.id)
          inboxByProject.delete(project.id)
        }
      }))
      otherFetchedAt = Date.now()
      if (myGeneration === generation) rebuild('ready')
    } catch {
      if (myGeneration === generation) rebuild('error')
    } finally {
      loading = undefined
    }
  })()
  return loading
}

/** 聊天区只在能定位到 AlFlow 工作区时链接化用户文本。 */
export function setChatWorkspaceId(next: string | undefined): void {
  if (workspaceId === next) return
  workspaceId = next
  if (snapshot.index.tickets.length > 0 || projectsState.length > 0) rebuild()
}

/** 面板卸载：清掉面板当前项目，聊天区改按当前会话工作区推断（避免非 AlFlow 会话仍按旧项目链接化）。 */
export function clearWorkbenchPanelDirectory(): void {
  if (panelCurrentProjectId === undefined) return
  panelCurrentProjectId = undefined
  rebuild()
}

/** 测试用：直接写入目录快照（不触发网络）。 */
export function setTicketDirectoryForTests(input: {
  tickets: Ticket[]
  projects: Project[]
  currentProjectId?: string
  roleLabels?: Record<string, string>
  status?: TicketDirectoryStatus
  inboxEventIds?: string[]
}): void {
  generation += 1
  loading = undefined
  projectsState = input.projects
  ticketsByProject.clear()
  const byProject = new Map<string, Ticket[]>()
  for (const ticket of input.tickets) {
    const list = byProject.get(ticket.projectId)
    if (list) list.push(ticket)
    else byProject.set(ticket.projectId, [ticket])
  }
  for (const [id, tickets] of byProject) ticketsByProject.set(id, tickets)
  panelCurrentProjectId = input.currentProjectId
  roleLabels = input.roleLabels ?? {}
  inboxByProject.clear()
  if (input.inboxEventIds?.length) inboxByProject.set(TEST_INBOX_KEY, new Set(input.inboxEventIds))
  rebuild(input.status ?? 'ready')
}

export function resetTicketDirectoryForTests(): void {
  generation += 1
  loading = undefined
  projectsState = []
  ticketsByProject.clear()
  inboxByProject.clear()
  roleLabels = {}
  panelCurrentProjectId = undefined
  workspaceId = undefined
  status = 'empty'
  lastRevision = undefined
  otherFetchedAt = 0
  otherFetchInFlight = undefined
  snapshot = { index: buildTicketIndex([], [], undefined), roleLabels: {}, status, inboxEventIds: new Set() }
  for (const listener of listeners) listener()
}
