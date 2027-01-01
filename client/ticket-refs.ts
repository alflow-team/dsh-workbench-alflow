// #164 任务引用纯逻辑层（无 React / 无网络）：
// - `#N` 词法（1–4 位、无前导零、边界排除）
// - 跨项目候选索引与稳定排序（当前项目优先）
// - `alflow://` 协议解析与白名单校验
// - hover / 卡片字段取值（状态 / 当前节点 / 负责角色 / 项目 / 进度）
// 这里不发起任何请求；索引由 ticket-directory 一次性批量读取后传入。

/** `#` + 1–4 位数字、首位非零；前后不能紧邻 ASCII 字母 / 数字 / 下划线 / `&` / `#` / `/`。 */
export const TICKET_REF_PATTERN = '(?<![A-Za-z0-9_&#/])#([1-9]\\d{0,3})(?![A-Za-z0-9_#])'

/** 供 RichText 的 INLINE_RE 复用（不带 g，由调用方组合）。 */
export const TICKET_REF_SOURCE = TICKET_REF_PATTERN

// 扫描用：后边界交给 lookahead，前边界用 allowedPrev 手工判断（避免每次调用都编译带 lookbehind 的正则）。
const TICKET_REF_SCAN = /#([1-9]\d{0,3})(?![A-Za-z0-9_#])/g

function allowedPrev(text: string, index: number): boolean {
  if (index === 0) return true
  const code = text.charCodeAt(index - 1)
  // ASCII 字母 / 数字 / 下划线 / & / # / /
  if (code >= 48 && code <= 57) return false
  if (code >= 65 && code <= 90) return false
  if (code >= 97 && code <= 122) return false
  return code !== 95 && code !== 38 && code !== 35 && code !== 47
}

export interface TicketRefStep {
  id?: string
  name?: string
  title?: string
}

/** 只声明渲染所需字段；真实的 Ticket 可直接赋值。 */
export interface TicketRefRecord {
  id: string
  projectId: string
  number: number
  title: string
  status: string
  assigneeRole?: string
  archived?: boolean
  updatedAt?: number
  workflowSteps?: TicketRefStep[]
}

export interface TicketRefProject {
  id: string
  name: string
  archived?: boolean
  workspaceId?: string
}

export interface TicketRefCandidate<T extends TicketRefRecord = TicketRefRecord> {
  ticket: T
  projectName: string
}

export interface TicketRefIndex<T extends TicketRefRecord = TicketRefRecord> {
  readonly byNumber: ReadonlyMap<number, readonly T[]>
  readonly projects: ReadonlyMap<string, TicketRefProject>
  readonly currentProjectId?: string
  readonly tickets: readonly T[]
}

export interface TicketRefMatch {
  number: number
  start: number
  end: number
}

/** 找 from 之后最近的合法 `#N`；不匹配代码 / 链接等由调用方在分词层处理。 */
export function findTicketRef(text: string, from = 0): TicketRefMatch | undefined {
  const re = new RegExp(TICKET_REF_SCAN.source, 'g')
  re.lastIndex = from
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (!allowedPrev(text, m.index)) continue
    return { number: Number(m[1]), start: m.index, end: m.index + m[0].length }
  }
  return undefined
}

/** 找出文本中的全部 `#N`（按出现顺序；同一编号可重复）。 */
export function findTicketRefs(text: string): TicketRefMatch[] {
  const out: TicketRefMatch[] = []
  const re = new RegExp(TICKET_REF_SCAN.source, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (!allowedPrev(text, m.index)) continue
    out.push({ number: Number(m[1]), start: m.index, end: m.index + m[0].length })
  }
  return out
}

export function buildTicketIndex<T extends TicketRefRecord>(
  tickets: readonly T[],
  projects: readonly TicketRefProject[],
  currentProjectId?: string,
): TicketRefIndex<T> {
  const projectMap = new Map<string, TicketRefProject>()
  for (const project of projects) projectMap.set(project.id, project)
  const byNumber = new Map<number, T[]>()
  for (const ticket of tickets) {
    if (ticket.archived === true) continue
    const project = projectMap.get(ticket.projectId)
    if (project?.archived === true) continue
    const list = byNumber.get(ticket.number)
    if (list) list.push(ticket)
    else byNumber.set(ticket.number, [ticket])
  }
  return { byNumber, projects: projectMap, currentProjectId, tickets }
}

export function emptyTicketIndex<T extends TicketRefRecord = TicketRefRecord>(
  currentProjectId?: string,
): TicketRefIndex<T> {
  return { byNumber: new Map(), projects: new Map(), currentProjectId, tickets: [] }
}

/**
 * 解析候选：跨项目未归档票；`projectId` 给定时严格限定，不回退其它项目。
 * 当前项目优先，其余按项目名 localeCompare（再按项目 id / 票号稳定兜底）。
 */
export function resolveTicketRefCandidates<T extends TicketRefRecord>(
  index: TicketRefIndex<T>,
  number: number,
  projectId?: string,
): TicketRefCandidate<T>[] {
  if (!Number.isInteger(number) || number < 1 || number > 9999) return []
  const raw = index.byNumber.get(number) ?? []
  const pool = projectId ? raw.filter((ticket) => ticket.projectId === projectId) : raw
  const current = index.currentProjectId
  const nameOf = (ticket: T) => index.projects.get(ticket.projectId)?.name ?? ticket.projectId
  return pool
    .slice()
    .sort((a, b) => {
      const aCurrent = a.projectId === current ? 0 : 1
      const bCurrent = b.projectId === current ? 0 : 1
      if (aCurrent !== bCurrent) return aCurrent - bCurrent
      const byName = nameOf(a).localeCompare(nameOf(b))
      if (byName !== 0) return byName
      const byProject = a.projectId.localeCompare(b.projectId)
      if (byProject !== 0) return byProject
      return a.number - b.number
    })
    .map((ticket) => ({ ticket, projectName: nameOf(ticket) }))
}

/** `#N` 链接 href（auto 引用不带参数；显式协议链接才带 project / round）。 */
export function ticketRefHref(number: number, options: { projectId?: string; round?: { node: string; round: number } } = {}): string {
  const params: string[] = []
  if (options.projectId) params.push(`project=${encodeURIComponent(options.projectId)}`)
  if (options.round) params.push(`round=${encodeURIComponent(options.round.node)}:${options.round.round}`)
  return `alflow://ticket/${number}${params.length ? `?${params.join('&')}` : ''}`
}

// ── alflow:// 协议 ─────────────────────────────────────────────────────────

export type AlflowTarget =
  | { kind: 'ticket'; number: number; projectId?: string; round?: { node: string; round: number } }
  | { kind: 'session'; sessionId: string }
  | { kind: 'inbox'; eventId: string }
  | { kind: 'document'; ticket: number; href: string; projectId?: string }
  | { kind: 'project'; projectId: string }

const UUID_OR_SAFE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/
const TICKET_NUMBER = /^[1-9]\d{0,3}$/
const NODE_ID = /^[A-Za-z0-9_-]{1,128}$/
const SAFE_PROJECT_ID = /^[A-Za-z0-9_.:-]{1,128}$/

function parseRound(raw: string | null): { node: string; round: number } | undefined {
  if (!raw) return undefined
  const i = raw.lastIndexOf(':')
  if (i <= 0) return undefined
  const node = raw.slice(0, i)
  const roundText = raw.slice(i + 1)
  if (!NODE_ID.test(node) || !/^[1-9]\d{0,5}$/.test(roundText)) return undefined
  return { node, round: Number(roundText) }
}

/**
 * 解析并校验 `alflow://` 地址。host 大小写不敏感；参数做白名单校验。
 * 非 alflow / 未知 host / 非法参数一律返回 undefined（调用方按纯文本处理）。
 */
export function parseAlflowUri(input: string): AlflowTarget | undefined {
  const raw = input.trim()
  if (!/^alflow:\/\//i.test(raw)) return undefined
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return undefined
  }
  if (url.protocol.toLowerCase() !== 'alflow:') return undefined
  const host = url.hostname.toLowerCase()
  // 只接受 `alflow://host/...`；不接受 `alflow:///path` 或查询里夹带外部地址。
  if (!host) return undefined
  const path = url.pathname.replace(/^\/+|\/+$/g, '')
  if (path.includes('/')) return undefined
  if (host === 'ticket') {
    if (!TICKET_NUMBER.test(path)) return undefined
    const projectId = url.searchParams.get('project') || undefined
    if (projectId !== undefined && !SAFE_PROJECT_ID.test(projectId)) return undefined
    const roundRaw = url.searchParams.get('round')
    const round = roundRaw === null ? undefined : parseRound(roundRaw)
    if (roundRaw !== null && !round) return undefined
    return { kind: 'ticket', number: Number(path), ...(projectId ? { projectId } : {}), ...(round ? { round } : {}) }
  }
  if (host === 'session') {
    return UUID_OR_SAFE.test(path) ? { kind: 'session', sessionId: path } : undefined
  }
  if (host === 'inbox') {
    return UUID_OR_SAFE.test(path) ? { kind: 'inbox', eventId: path } : undefined
  }
  if (host === 'project') {
    return SAFE_PROJECT_ID.test(path) ? { kind: 'project', projectId: path } : undefined
  }
  if (host === 'document') {
    const ticketRaw = url.searchParams.get('ticket')
    const href = url.searchParams.get('href') ?? ''
    if (!ticketRaw || !TICKET_NUMBER.test(ticketRaw)) return undefined
    // URLSearchParams 已解码一次；拒绝空值 / 控制字符；不执行任何脚本 / HTML。
    if (!href.trim() || /[\u0000-\u001f\u007f]/.test(href)) return undefined
    const projectId = url.searchParams.get('project') || undefined
    if (projectId !== undefined && !SAFE_PROJECT_ID.test(projectId)) return undefined
    return { kind: 'document', ticket: Number(ticketRaw), href, ...(projectId ? { projectId } : {}) }
  }
  return undefined
}

// ── hover / 卡片字段 ───────────────────────────────────────────────────────

const SYSTEM_STATUS: Record<string, string> = {
  blocked: '阻塞',
  done: '已完成',
  cancelled: '已取消',
}

export function stepTitleOf(steps: readonly TicketRefStep[] | undefined, id: string): string | undefined {
  const step = (steps ?? []).find((item) => (item.id ?? item.name) === id)
  return step?.title || step?.name || undefined
}

export function isSystemStatus(status: string): boolean {
  return status in SYSTEM_STATUS
}

export function ticketStatusLabel(status: string): string {
  return SYSTEM_STATUS[status] ?? '进行中'
}

export function ticketCurrentNodeLabel(ticket: Pick<TicketRefRecord, 'status' | 'workflowSteps'>): string {
  if (isSystemStatus(ticket.status)) return '—'
  return stepTitleOf(ticket.workflowSteps, ticket.status) ?? ticket.status ?? '—'
}

export function ticketRoleLabel(assigneeRole: string | undefined, roleLabels: Record<string, string> | undefined): string {
  if (!assigneeRole) return '—'
  return roleLabels?.[assigneeRole] ?? assigneeRole
}

export interface TicketRefProgress {
  done: number
  total: number
}

/** 仅在节点态且能定位当前步骤时给进度；系统态 / 数据缺失不显示（不显示假进度）。 */
export function ticketRefProgress(ticket: Pick<TicketRefRecord, 'status' | 'workflowSteps'>): TicketRefProgress | undefined {
  if (isSystemStatus(ticket.status)) return undefined
  const steps = ticket.workflowSteps ?? []
  const index = steps.findIndex((step) => (step.id ?? step.name) === ticket.status)
  if (index < 0 || steps.length === 0) return undefined
  return { done: index, total: steps.length }
}

export interface TicketRefDisplay {
  number: number
  title: string
  projectName: string
  statusLabel: string
  nodeLabel: string
  roleLabel: string
  roundLabel?: string
  progress?: TicketRefProgress
  isSystem: boolean
}

/** 统一取值：缺失用 `—`，不显示假数据。 */
export function ticketRefDisplay(
  candidate: Pick<TicketRefCandidate, 'ticket' | 'projectName'>,
  roleLabels: Record<string, string> | undefined,
  round?: { node: string; round: number },
): TicketRefDisplay {
  const ticket = candidate.ticket
  const roundLabel = round ? `${stepTitleOf(ticket.workflowSteps, round.node) ?? round.node} · 第 ${round.round} 轮` : undefined
  const progress = ticketRefProgress(ticket)
  return {
    number: ticket.number,
    title: ticket.title?.trim() || '—',
    projectName: candidate.projectName || '—',
    statusLabel: ticketStatusLabel(ticket.status),
    nodeLabel: ticketCurrentNodeLabel(ticket),
    roleLabel: ticketRoleLabel(ticket.assigneeRole, roleLabels),
    ...(roundLabel ? { roundLabel } : {}),
    ...(progress ? { progress } : {}),
    isSystem: isSystemStatus(ticket.status),
  }
}
