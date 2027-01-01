// AlFlow 页面操作工具集 / item↔ticket 适配的 Host 唯一实现（#15 / WP-A）。
//
// 设计约束（PRD docs/AlFlow页面操作工具集与item-ticket适配-PRD.md）：
// - 一个操作、两个调用方：Client UI（ui.navigate / next / ack / ui.status）
//   与 bot adapter 工具都调用这里，不各写一套。
// - 对 AlFlow 数据零写入：只读 snapshot，不调用 WorkbenchService 的写方法；
//   导航意图只是 Host 内存里的临时对象（TTL 30s），不是 AlFlow 数据。
// - 授权 / 写操作一律 forbidden；只有 5 个只读导航动作。
// - 状态字段与看板 / 详情同源：deriveExecutionStatus / deriveRemoteExecutionStatus
//   + roundsWithLiveness / mergeExecutionRecordRounds / collectDocLinks。
import { randomUUID } from 'node:crypto'
import { isUserPendingMessage } from '../domain/message-lifecycle'

import type {
  ActivityType,
  Project,
  RoundState,
  Store,
  Ticket,
  TicketExecutionKind,
  WaitReason,
} from '../domain/types'
import { cleanDocLinks, collectDocLinks, docHrefDropReason, type DocLink } from '../domain/doc-links'
import { hrefExistsLocally, isUrlHref, repoRefs } from './local-docs'
import { isOpenableDocEntry, isOpenableDocHref } from './doc-openable'
import { stepIdOf } from '../domain/workflow'
import {
  deriveExecutionStatus,
  deriveRemoteExecutionStatus,
  type TicketExecutionStatus,
} from './stop-status'
import {
  mergeExecutionRecordRounds,
  roundViews,
  roundsWithLiveness,
  type NodeRoundView,
} from './rounds'
import type { RoundEvent } from './round-outcome'

export const ALFLOW_WORKBENCH_SERVICE = 'alflowWorkbench'

export const NAVIGATE_ACTIONS = [
  'open_ticket',
  'open_board',
  'open_inbox',
  'open_round',
  'open_document',
] as const
export type NavigateAction = (typeof NAVIGATE_ACTIONS)[number]
export type NavigateSource = 'ui' | 'agent'

export type NavigateErrorCode =
  | 'invalid_params'
  | 'forbidden'
  | 'ticket_not_found'
  | 'ticket_archived'
  | 'ambiguous_ticket'
  | 'project_not_found'
  | 'ticket_not_in_project'
  | 'round_not_found'
  | 'document_not_found'
  | 'event_not_found'
  | 'panel_unavailable'
  | 'client_timeout'
  | 'apply_failed'
  | 'service_unavailable'

export interface TicketRef {
  id: string
  number: number
  title: string
  projectId: string
  projectName: string
  archived: boolean
  parentId?: string
  parentNumber?: number
}

export type NavigateCandidate = TicketRef | { node: string; round: number }

export interface NavigateError {
  code: NavigateErrorCode
  message: string
  hint?: string
  candidates?: NavigateCandidate[]
}

export interface TicketStatusRound {
  node: string
  round: number
  state: RoundState
  startedAt: number
  finishedAt?: number
  summary?: string
  verdict?: 'pass' | 'fail'
  questions?: string[]
}

export interface TicketStatusRecentRound {
  node: string
  round: number
  /** 轮次状态文案（与 view.round.label 同源）。 */
  label: string
  at: number
  summary?: string
  /** 补充字段：机器可读的轮次状态。 */
  state?: RoundState
  /** 补充字段：节点标题（node 是节点 id）。 */
  nodeTitle?: string
}

export interface TicketStatusNeedsYouItem {
  type: 'question' | 'acceptance' | 'approval' | 'message'
  title: string
  detail: string
  inboxEventId?: string
}

export interface TicketStatusNeedsYou {
  count: number
  items: TicketStatusNeedsYouItem[]
}

export interface TicketStatusDocument {
  index: number
  href: string
  title: string
  source: DocLink['source']
}

export interface TicketStatusDeliveryTarget {
  id: string
  label: string
  url?: string
  status: string
  environment?: string
}

export interface TicketStatus {
  ticket: TicketRef
  node: { id: string; title: string; isGate: boolean; approvalByUser: boolean } | null
  phase: 'active' | 'blocked' | 'done' | 'cancelled'
  execution: { kind: TicketExecutionKind; label: string; detail: string }
  waitReason?: { code: WaitReason | 'stuck' | 'unbound'; label: string; detail: string }
  round?: TicketStatusRound
  recentRounds: TicketStatusRecentRound[]
  progress: { stepsDone: number; stepsTotal: number; subtasksDone?: number; subtasksTotal?: number }
  needsYou?: TicketStatusNeedsYou
  documents: TicketStatusDocument[]
  deliveryTargets: TicketStatusDeliveryTarget[]
  lastActivity: { type: ActivityType; at: number; text: string }
  /** #70 E2：最近一次 transition 的推进设备 / 时间 / 目标节点。 */
  lastTransition?: { deviceId?: string; deviceName?: string; at: number; from?: string; to: string; text: string }
  updatedAt: number
  version: number
}

/** 单票模式：{ok:true, ...TicketStatus}；列表模式：{ok:true, count, tickets}。 */
export type TicketStatusResult =
  | ({ ok: true } & TicketStatus)
  | { ok: true; count: number; tickets: TicketStatus[] }
  | { ok: false; error: NavigateError }

export interface TicketStatusInput {
  ticket?: string
  project?: string
  filter?: string
  limit?: number
}

/**
 * #90 QA r1：只读项目信息（#142：项目级 main 已废除，不再暴露 mainSessionId）。
 * 纯读 snapshot，没有任何写入。
 */
export interface ProjectInfo {
  id: string
  name: string
  archived: boolean
}

export type ProjectInfoResult =
  | { ok: true; project: ProjectInfo }
  | { ok: false; error: NavigateError }

export interface NavigateView {
  tab: 'board' | 'inbox'
  detail?: true
  round?: { node: string; round: number; state: RoundState; label: string }
  document?: { href: string; title: string; source: string; openedAs: 'browser' | 'preview' | 'system' }
  event?: { id: string }
  highlightTicket?: string
  boardView?: 'kanban' | 'list'
}

export interface NavigationIntent {
  navId: string
  action: NavigateAction
  source: NavigateSource
  view: NavigateView
  ticket?: TicketRef
  projectId?: string
  workspaceId?: string
}

export interface NavigateResult {
  ok: boolean
  navId: string
  action: string
  applied: boolean
  source: NavigateSource
  panel?: 'sidebar' | 'workbench'
  projectSwitched?: boolean
  /** 成功时的目标项目 / 工作区（两步同源；UI 可据此开跨项目标签页）。 */
  projectId?: string
  workspaceId?: string
  view?: NavigateView
  ticket?: TicketRef
  status?: TicketStatus
  /** ack ok:true 时客户端上报的「部分应用」说明（逐条 ≤120 字，最多 10 条）。 */
  warnings?: string[]
  error?: NavigateError
}

export interface NavigateInput {
  action?: string
  ticket?: string
  project?: string
  node?: string
  round?: number
  document?: string
  view?: string
  event?: string
}

export interface NavigateOptions {
  source?: NavigateSource
  clientId?: string
  waitMs?: number
}

export interface NavigationClientInput {
  clientId: string
  visible?: boolean
  focused?: boolean
  panelMounted?: boolean
  shell?: 'sidebar' | 'workbench'
  projectId?: string
  workspaceId?: string
  waitMs?: number
}

export type NavigationNextResult =
  | { ok: true; intent: NavigationIntent | null }
  | { ok: false; error: NavigateError }

export interface NavigateAckInput {
  navId: string
  ok: boolean
  error?: string
  /** 可选：ack 的客户端 id；不传时用该意图被投递给的客户端。 */
  clientId?: string
  /** 可选：部分应用说明（如「跳过项目切换」）；ok:true 时透传到 NavigateResult.warnings。 */
  warnings?: string[]
}

/** item ↔ ticket 绑定键（bot 侧存储；AlFlow 不新增持久化）。 */
export interface TicketBinding {
  kind: 'alflow-ticket'
  ticketId: string
  projectId: string
  number: number
  title: string
  source: 'alflow'
}

export function ticketBindingOf(
  ticket: Pick<TicketRef, 'id' | 'projectId' | 'number' | 'title'>,
): TicketBinding {
  return {
    kind: 'alflow-ticket',
    ticketId: ticket.id,
    projectId: ticket.projectId,
    number: ticket.number,
    title: ticket.title,
    source: 'alflow',
  }
}

export interface AlflowWorkbenchDeps {
  snapshot(): Promise<{ state: Store; revision: number }>
  agents?: () => { get(id: string): unknown } | undefined
  readSessionEvents?: (
    sessionId: string,
    ttlMs: number,
  ) => Promise<RoundEvent[] | undefined> | RoundEvent[] | undefined
  localDeviceId?: () => Promise<string | undefined> | string | undefined
  deviceName?: (deviceId: string) => Promise<string | undefined> | string | undefined
  version?: string
  now?: () => number
  /** 被选客户端超时未 ack 的改投窗口，默认 1500ms；测试可调小。 */
  offerTimeoutMs?: number
  /**
   * #159：该票「相关文档」清单（面板清单与 open_document 白名单同源，由宿主注入同一份清单结果）。
   * 未注入或调用抛错时 open_document 回退旧 TicketStatus.documents 白名单（不放行任意路径）。
   */
  docEntriesForTicket?: (ticketId: string) => Promise<{
    items: Array<{ href: string; title?: string; tier?: string; availability: string; change?: string }>
  }>
}

export interface ResolveSuccess {
  ok: true
  ticket: TicketRef
}

export interface ResolveFailure {
  ok: false
  error: NavigateError
}

export type ResolveTicketResult = ResolveSuccess | ResolveFailure

export const WAIT_REASON_LABEL: Record<WaitReason | 'stuck' | 'unbound', string> = {
  waiting_human: '等待用户回复',
  waiting_env: '等待测试环境',
  no_agent: '等待派发',
  agent_died: '子代理已结束但未提交结果',
  stuck: '子代理长时间无进展',
  unbound: '子代理正在启动',
  waiting_host: '限流熔断（等待宿主）',
}

export const ROUND_STATE_LABEL: Record<RoundState, string> = {
  running: '运行中',
  settled: '已完成',
  ended_no_result: '已结束，没有提交结果',
  stuck: '卡住',
  unbound: '正在启动',
  interrupted: '已中断',
  orphan: '孤儿',
  superseded: '已取代',
}

const LIST_FILTERS = ['needs_you', 'open', 'waiting_human', 'running'] as const

const DEFAULT_NAV_WAIT_MS = 5000
const MAX_NAV_WAIT_MS = 30000
const DEFAULT_OFFER_TIMEOUT_MS = 1500

/**
 * ui.navigate.next 长轮询挂起上限。客户端入口层（client/index.tsx createNavigationRuntime）
 * 无条件常驻这条走 /api 的长轮询；DSH Desktop 安装官方更新前的 update-tasks lock 会先锁定、
 * 再 await 排空全部在途 /api 请求，Electron 侧以 10s 为上限——任一时刻只要还有一条长轮询在途，
 * 排空就必然超时，官方更新报 `task inspection timed out` 永远装不上。
 * 因此默认值与硬上限都压到 5s（远小于 10s），任何客户端传更大的 waitMs 都在这里被 clamp。
 * DEFAULT_NAV_WAIT_MS / MAX_NAV_WAIT_MS 是 agent 路径 navigate()（进程内调用，不走 HTTP），不受此约束。
 */
export const DEFAULT_NEXT_WAIT_MS = 5000
export const MAX_NEXT_WAIT_MS = 5000
const CLIENT_STALE_MS = 60_000
const NAV_INTENT_TTL_MS = 30_000
const MAX_SETTLED = 200
const MAX_STATUS_BYTES = 2048
const MAX_RECENT_ROUNDS = 3
const MAX_DOCUMENTS = 20
const MAX_NEEDS_YOU = 3
const MAX_ROUND_SUMMARY = 300
const MAX_RECENT_ROUND_SUMMARY = 200
const MAX_LAST_ACTIVITY_TEXT = 200
const MAX_ACK_WARNINGS = 10
const MAX_ACK_WARNING_LENGTH = 120

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function clip(value: unknown, max: number): string {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  return flat.slice(0, Math.max(0, max - 1)) + '…'
}

function errorOf(
  code: NavigateErrorCode,
  message: string,
  hint?: string,
  candidates?: NavigateCandidate[],
): NavigateError {
  return {
    code,
    message,
    ...(hint ? { hint } : {}),
    ...(candidates && candidates.length > 0 ? { candidates } : {}),
  }
}

/** 内部异常统一包装成结构化失败（AC17：失败必带 ok:false + error.code）。 */
function internalError(error: unknown): NavigateError {
  const detail = error instanceof Error ? error.message : String(error ?? '')
  return errorOf(
    'service_unavailable',
    'AlFlow 页面操作服务内部错误：' + clip(detail || '未知错误', 200),
    '稍后重试；若持续出现，查看 DSH Host 日志。',
  )
}

/** ack.warnings：仅接受字符串数组；逐条 trim / 压到 120 字，丢弃空串，最多 10 条。 */
function normalizeWarnings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const warnings: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = clip(item, MAX_ACK_WARNING_LENGTH)
    if (text) warnings.push(text)
    if (warnings.length >= MAX_ACK_WARNINGS) break
  }
  return warnings.length > 0 ? warnings : undefined
}

function projectNameOf(state: Store, projectId: string): string {
  return state.projects.find((project) => project.id === projectId)?.name ?? projectId
}

function workspaceIdOf(state: Store, projectId: string | undefined): string | undefined {
  if (!projectId) return undefined
  return state.projects.find((project) => project.id === projectId)?.workspaceId
}

function toTicketRef(ticket: Ticket, state: Store): TicketRef {
  const parent = ticket.parentId ? state.tickets.find((item) => item.id === ticket.parentId) : undefined
  return {
    id: ticket.id,
    number: ticket.number,
    title: ticket.title,
    projectId: ticket.projectId,
    projectName: projectNameOf(state, ticket.projectId),
    archived: ticket.archived === true,
    ...(ticket.parentId ? { parentId: ticket.parentId } : {}),
    ...(parent ? { parentNumber: parent.number } : {}),
  }
}

function resolveProjectInState(
  state: Store,
  ref: string,
): { ok: true; project: Project } | { ok: false; error: NavigateError } {
  const raw = String(ref ?? '').trim()
  if (!raw) {
    return { ok: false, error: errorOf('invalid_params', 'project 参数不能为空。', '传项目 id 或项目名称。') }
  }
  let matches = state.projects.filter((project) => project.id === raw)
  if (matches.length === 0) {
    const needle = raw.toLowerCase()
    matches = state.projects.filter((project) => project.name.trim().toLowerCase() === needle)
    if (matches.length === 0) {
      matches = state.projects.filter((project) => project.name.toLowerCase().includes(needle))
    }
  }
  if (matches.length === 0) {
    return { ok: false, error: errorOf('project_not_found', '没有找到项目「' + raw + '」。', '先确认项目 id / 名称。') }
  }
  if (matches.length > 1) {
    return {
      ok: false,
      error: errorOf(
        'invalid_params',
        '项目引用「' + raw + '」匹配到多个项目：' + matches.slice(0, 5).map((project) => project.name).join('、') + '。',
        '请用项目 id 精确指定。',
      ),
    }
  }
  return { ok: true, project: matches[0]! }
}

/** 引用解析：UUID / #编号 / 编号 / 标题精确（忽略大小写）→ 唯一子串。 */
export function resolveTicketInState(state: Store, ref: string, projectId?: string): ResolveTicketResult {
  const raw = String(ref ?? '').trim()
  if (!raw) {
    return {
      ok: false,
      error: errorOf('invalid_params', '缺少 ticket 参数：需要任务 id、#编号 或标题。', '传 ticket 引用，例如 #15、15 或任务 id。'),
    }
  }
  const pool = projectId ? state.tickets.filter((ticket) => ticket.projectId === projectId) : state.tickets
  let matches: Ticket[] = []
  if (UUID_RE.test(raw)) {
    matches = pool.filter((ticket) => ticket.id === raw)
  } else {
    const numbered = raw.startsWith('#') ? raw.slice(1).trim() : raw
    if (/^\d+$/.test(numbered)) {
      const number = Number(numbered)
      matches = pool.filter((ticket) => ticket.number === number)
    } else {
      const needle = raw.toLowerCase()
      const exact = pool.filter((ticket) => ticket.title.trim().toLowerCase() === needle)
      matches = exact.length > 0 ? exact : pool.filter((ticket) => ticket.title.toLowerCase().includes(needle))
    }
  }
  if (matches.length === 0) {
    return {
      ok: false,
      error: errorOf(
        'ticket_not_found',
        '没有找到任务「' + raw + '」。',
        '用 alflow_ticket_status{filter:"open"} 列出候选，或确认任务引用 / 项目。',
      ),
    }
  }
  if (matches.length > 1) {
    const candidates = matches.slice(0, 5).map((ticket) => toTicketRef(ticket, state))
    return {
      ok: false,
      error: errorOf(
        'ambiguous_ticket',
        '找到 ' + matches.length + ' 张匹配「' + raw + '」的任务，请用 project 消歧或改用任务 id。',
        '带 project 参数，或改用任务 id。',
        candidates,
      ),
    }
  }
  const ticket = matches[0]!
  if (ticket.archived) {
    return {
      ok: false,
      error: errorOf(
        'ticket_archived',
        '任务 #' + ticket.number + ' 已归档。',
        '可在工作台勾选「显示已归档」查看；建议解除 item 绑定。',
      ),
    }
  }
  return { ok: true, ticket: toTicketRef(ticket, state) }
}

function roundStateOf(round: NodeRoundView): RoundState {
  if (round.state) return round.state
  if (round.supersededAt) return 'superseded'
  if (round.interruptedAt) return 'interrupted'
  if (round.finishedAt) return 'settled'
  if (round.stuckAt) return 'stuck'
  return 'running'
}

function nodeTitleOf(ticket: Ticket, nodeId: string): string {
  const step = ticket.workflowSteps.find((candidate) => stepIdOf(candidate) === nodeId)
  return step?.title || step?.name || ticket.legacyStepLabels?.[nodeId] || nodeId
}

function terminalExecution(ticket: Ticket): { kind: TicketExecutionKind; label: string; detail: string } {
  if (ticket.status === 'done') return { kind: 'stopped', label: '已完成', detail: '任务已完成' }
  if (ticket.status === 'cancelled') return { kind: 'stopped', label: '已取消', detail: '任务已取消' }
  return { kind: 'not_started', label: '待派发', detail: '当前节点尚未派发子代理' }
}

function waitReasonDetail(
  ticket: Ticket,
  code: WaitReason | 'stuck' | 'unbound',
  rounds: NodeRoundView[],
): string {
  if (code === 'waiting_human') {
    const pendingQuestion = (ticket.openQuestions ?? []).find(
      (question) => !question.resolvedAt && !question.repliedAt
        && (!question.nodeId || question.nodeId === ticket.status),
    )
    return pendingQuestion ? clip(pendingQuestion.question, 200) : '等待用户确认或回复'
  }
  if (code === 'waiting_env') {
    return ticket.env?.status === 'provisioning' ? '测试环境准备中' : '排队等待测试环境'
  }
  if (code === 'stuck') {
    const stuckRound = rounds.find((round) => round.state === 'stuck')
    return clip(stuckRound?.stuckReason ?? '子代理长时间无进展', 200)
  }
  if (code === 'unbound') return '子代理正在启动'
  if (code === 'agent_died') return '子代理已结束但未提交结果'
  if (code === 'no_agent') return '等待派发子代理'
  return ''
}

/** Host 版 waitReasonOf：与 client/api.ts 的规则一致（live 由 roundsWithLiveness 的 live 字段提供）。 */
function waitReasonOfTicket(
  ticket: Ticket,
  rounds: NodeRoundView[],
): { code: WaitReason | 'stuck' | 'unbound'; label: string; detail: string } | undefined {
  if (ticket.status === 'done' || ticket.status === 'cancelled') return undefined
  let code: WaitReason | 'stuck' | 'unbound' | undefined
  if (ticket.waitReason) code = ticket.waitReason
  else if (ticket.env && (ticket.env.status === 'provisioning' || ticket.env.status === 'waiting')) code = 'waiting_env'
  else {
    const open = rounds.filter((round) => !round.finishedAt && !round.supersededAt && !round.interruptedAt)
    if (open.some((round) => round.state === 'stuck')) code = 'stuck'
    else if (open.some((round) => round.state === 'ended_no_result' && round.live === false)) code = 'agent_died'
    else if (open.some((round) => (round.bindPending || !round.sessionId) && round.live !== true)) code = 'unbound'
    else if (open.some((round) => round.live === false)) code = 'agent_died'
  }
  if (!code) return undefined
  return {
    code,
    label: WAIT_REASON_LABEL[code],
    detail: clip(waitReasonDetail(ticket, code, rounds), 200),
  }
}

function classifyUserAction(detail: string): TicketStatusNeedsYouItem['type'] {
  if (/验收/.test(detail)) return 'acceptance'
  if (/(审批|发布|放行)/.test(detail)) return 'approval'
  return 'question'
}

function normalizeLimit(value: unknown): number {
  if (value === undefined || value === null || value === '') return 20
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n)) return 20
  return Math.min(50, Math.max(1, n))
}

function clampWait(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

/**
 * 单票返回硬上限 2048 字节（PRD AC9）。溢出时按固定顺序收缩：
 * 先压长文本，再从尾部丢 documents / recentRounds / needsYou.items / deliveryTargets。
 * 保留下来的 documents[].index 仍指向 collectDocLinks 的原始序号。
 */
export function fitStatusBudget(status: TicketStatus): TicketStatus {
  const bytes = (value: TicketStatus) => Buffer.byteLength(JSON.stringify(value), 'utf8')
  if (bytes(status) <= MAX_STATUS_BYTES) return status
  const slim = JSON.parse(JSON.stringify(status)) as TicketStatus
  if (slim.round?.summary) slim.round.summary = clip(slim.round.summary, 120)
  if (slim.round?.questions) slim.round.questions = slim.round.questions.slice(0, 2).map((question) => clip(question, 60))
  for (const round of slim.recentRounds) if (round.summary) round.summary = clip(round.summary, 80)
  if (slim.needsYou) {
    for (const item of slim.needsYou.items) {
      item.title = clip(item.title, 40)
      item.detail = clip(item.detail, 100)
    }
  }
  slim.lastActivity.text = clip(slim.lastActivity.text, 100)
  if (bytes(slim) <= MAX_STATUS_BYTES) return slim
  while (slim.documents.length > 0 && bytes(slim) > MAX_STATUS_BYTES) slim.documents.pop()
  while (slim.recentRounds.length > 0 && bytes(slim) > MAX_STATUS_BYTES) slim.recentRounds.pop()
  if (slim.needsYou) {
    while (slim.needsYou.items.length > 0 && bytes(slim) > MAX_STATUS_BYTES) slim.needsYou.items.pop()
  }
  while (slim.deliveryTargets.length > 0 && bytes(slim) > MAX_STATUS_BYTES) slim.deliveryTargets.pop()
  if (bytes(slim) > MAX_STATUS_BYTES && slim.round) {
    delete slim.round.questions
    if (slim.round.summary) slim.round.summary = clip(slim.round.summary, 60)
  }
  if (bytes(slim) > MAX_STATUS_BYTES) slim.lastActivity.text = clip(slim.lastActivity.text, 40)
  if (bytes(slim) > MAX_STATUS_BYTES) slim.ticket.title = clip(slim.ticket.title, 60)
  return slim
}

interface ClientRecord {
  clientId: string
  visible: boolean
  focused: boolean
  panelMounted: boolean
  shell: 'sidebar' | 'workbench'
  projectId?: string
  workspaceId?: string
  lastSeen: number
  waiter?: { resolve: (intent: NavigationIntent | null) => void; timer: ReturnType<typeof setTimeout> }
  /** 未消费的投递（FIFO）：同一个客户端可同时承接多个 pending，next 按顺序取。 */
  offers: string[]
}

interface PendingNavigation {
  navId: string
  action: NavigateAction
  source: NavigateSource
  intent: NavigationIntent
  view: NavigateView
  ticket?: TicketRef
  status?: TicketStatus
  targetProjectId?: string
  targetWorkspaceId?: string
  createdAt: number
  attempted: Set<string>
  offeredTo?: string
  offerTimer?: ReturnType<typeof setTimeout>
  deadlineTimer?: ReturnType<typeof setTimeout>
  cleanupTimer?: ReturnType<typeof setTimeout>
  settled: boolean
  resolve?: (result: NavigateResult) => void
  clientId?: string
}

interface PreparedNavigation {
  view: NavigateView
  ticket?: TicketRef
  status?: TicketStatus
  targetProjectId?: string
  targetWorkspaceId?: string
}

const FORBIDDEN_MESSAGE = '授权类 / 写操作只能由用户在工作台完成，bot 不能代点。'

export class AlflowWorkbenchService {
  readonly version: string
  private readonly deps: AlflowWorkbenchDeps
  private readonly pending = new Map<string, PendingNavigation>()
  private readonly settled = new Map<string, { result: NavigateResult; at: number }>()
  private readonly clients = new Map<string, ClientRecord>()
  private readonly offerTimeoutMs: number
  private readonly now: () => number

  constructor(deps: AlflowWorkbenchDeps) {
    this.deps = deps
    this.version = deps.version ?? '0.0.0'
    this.now = deps.now ?? (() => Date.now())
    this.offerTimeoutMs = deps.offerTimeoutMs ?? DEFAULT_OFFER_TIMEOUT_MS
  }

  async resolveTicket(ref: string, project?: string): Promise<ResolveTicketResult> {
    try {
      return await this.resolveTicketImpl(ref, project)
    } catch (error) {
      return { ok: false, error: internalError(error) }
    }
  }

  private async resolveTicketImpl(ref: string, project?: string): Promise<ResolveTicketResult> {
    const { state } = await this.deps.snapshot()
    const projectRef = typeof project === 'string' ? project.trim() : ''
    if (projectRef) {
      const resolvedProject = resolveProjectInState(state, projectRef)
      if (!resolvedProject.ok) return { ok: false, error: resolvedProject.error }
      return resolveTicketInState(state, ref, resolvedProject.project.id)
    }
    return resolveTicketInState(state, ref)
  }

  /**
   * 只读项目信息（#90 QA r1）：项目本身（#142 起不再有项目 main 会话）。
   * 只读 snapshot，不写 AlFlow 数据，也不改任何项目 / 任务状态。
   */
  async projectInfo(projectId: string): Promise<ProjectInfoResult> {
    try {
      const { state } = await this.deps.snapshot()
      const resolved = resolveProjectInState(state, projectId)
      if (!resolved.ok) return resolved
      return {
        ok: true,
        project: {
          id: resolved.project.id,
          name: resolved.project.name,
          archived: resolved.project.archived === true,
        },
      }
    } catch (error) {
      return { ok: false, error: internalError(error) }
    }
  }

  // -------------------------------------------------------------------------
  // 只读状态查询（#15 页面操作契约）。本服务**没有任何写入口**：宿主写桥已在
  // #90 安全审查 r2 整体拆除，`alflow_ui_navigate` 仍然拒绝所有写 action
  // (`forbidden`)。写操作走既有 alflow_* 工具层，由工具层校验会话归属。
  // -------------------------------------------------------------------------

  async ticketStatus(input: TicketStatusInput = {}): Promise<TicketStatusResult> {
    try {
      return await this.ticketStatusImpl(input)
    } catch (error) {
      return { ok: false, error: internalError(error) }
    }
  }

  private async ticketStatusImpl(input: TicketStatusInput = {}): Promise<TicketStatusResult> {
    const { state } = await this.deps.snapshot()
    const projectRef = typeof input.project === 'string' ? input.project.trim() : ''
    let projectId: string | undefined
    if (projectRef) {
      const resolvedProject = resolveProjectInState(state, projectRef)
      if (!resolvedProject.ok) return { ok: false, error: resolvedProject.error }
      projectId = resolvedProject.project.id
    }
    const localDeviceId = await this.deps.localDeviceId?.()
    const ticketRef = typeof input.ticket === 'string' ? input.ticket.trim() : ''
    if (ticketRef) {
      const resolved = resolveTicketInState(state, ticketRef, projectId)
      if (!resolved.ok) return { ok: false, error: resolved.error }
      const ticket = state.tickets.find((item) => item.id === resolved.ticket.id)!
      const status = await this.buildTicketStatus(ticket, state, localDeviceId)
      return { ok: true, ...status }
    }
    const filter = input.filter === undefined || input.filter === null || input.filter === ''
      ? 'open'
      : String(input.filter)
    if (!(LIST_FILTERS as readonly string[]).includes(filter)) {
      return {
        ok: false,
        error: errorOf(
          'invalid_params',
          'filter 只能是 needs_you / open / waiting_human / running。',
          '不传 filter 默认 open。',
        ),
      }
    }
    const limit = normalizeLimit(input.limit)
    let base = state.tickets.filter((ticket) => !ticket.archived && ticket.status !== 'done' && ticket.status !== 'cancelled')
    if (projectId) base = base.filter((ticket) => ticket.projectId === projectId)
    const statuses: TicketStatus[] = []
    for (const ticket of base) statuses.push(await this.buildTicketStatus(ticket, state, localDeviceId))
    let matched = statuses
    if (filter === 'needs_you') matched = matched.filter((status) => (status.needsYou?.count ?? 0) > 0)
    else if (filter === 'waiting_human') {
      matched = matched.filter((status) => status.execution.kind === 'waiting_feedback'
        || status.waitReason?.code === 'waiting_human')
    } else if (filter === 'running') matched = matched.filter((status) => status.execution.kind === 'running')
    matched.sort((left, right) => right.updatedAt - left.updatedAt)
    matched = matched.slice(0, limit)
    return { ok: true, count: matched.length, tickets: matched }
  }

  /**
   * 导航 Host 方法的唯一入口（agent 路径默认等待客户端 ack；source=ui 时返回 applied:false
   * 的意图，Client 本地 applyNavigation 后再调 ackNavigation 结算）。
   */
  async navigate(input: NavigateInput, options: NavigateOptions = {}): Promise<NavigateResult> {
    const navId = 'nav_' + randomUUID()
    const source: NavigateSource = options.source === 'ui' ? 'ui' : 'agent'
    const actionRaw = typeof input?.action === 'string' ? input.action.trim() : ''
    try {
      return await this.navigateImpl(navId, source, actionRaw, input, options)
    } catch (error) {
      return this.failure(navId, actionRaw, source, internalError(error))
    }
  }

  /** navigate 的主体；内部异常由 navigate 统一包装成 service_unavailable。 */
  private async navigateImpl(
    navId: string,
    source: NavigateSource,
    actionRaw: string,
    input: NavigateInput,
    options: NavigateOptions,
  ): Promise<NavigateResult> {
    if (!actionRaw) {
      return this.failure(navId, '', source, errorOf(
        'invalid_params',
        '缺少 action。',
        'action 取 open_ticket / open_board / open_inbox / open_round / open_document。',
      ))
    }
    if (!(NAVIGATE_ACTIONS as readonly string[]).includes(actionRaw)) {
      return this.failure(navId, actionRaw, source, errorOf('forbidden', FORBIDDEN_MESSAGE))
    }
    const action = actionRaw as NavigateAction
    const { state } = await this.deps.snapshot()
    const localDeviceId = await this.deps.localDeviceId?.()
    const prepared = await this.prepareNavigation(state, input, action, localDeviceId)
    if (!prepared.ok) return this.failure(navId, action, source, prepared.error)

    const intent: NavigationIntent = {
      navId,
      action,
      source,
      view: prepared.value.view,
      ...(prepared.value.ticket ? { ticket: prepared.value.ticket } : {}),
      ...(prepared.value.targetProjectId ? { projectId: prepared.value.targetProjectId } : {}),
      ...(prepared.value.targetWorkspaceId ? { workspaceId: prepared.value.targetWorkspaceId } : {}),
    }
    const pending: PendingNavigation = {
      navId,
      action,
      source,
      intent,
      view: prepared.value.view,
      ...(prepared.value.ticket ? { ticket: prepared.value.ticket } : {}),
      ...(prepared.value.status ? { status: prepared.value.status } : {}),
      ...(prepared.value.targetProjectId ? { targetProjectId: prepared.value.targetProjectId } : {}),
      ...(prepared.value.targetWorkspaceId ? { targetWorkspaceId: prepared.value.targetWorkspaceId } : {}),
      createdAt: this.now(),
      attempted: new Set<string>(),
      settled: false,
      ...(options.clientId ? { clientId: options.clientId } : {}),
    }
    this.pending.set(navId, pending)

    if (source === 'ui') {
      // UI 路径不投递：调用方拿到意图后本地 applyNavigation，再 ui.navigate.ack 结算。
      pending.cleanupTimer = setTimeout(() => this.expirePending(navId), NAV_INTENT_TTL_MS)
      pending.cleanupTimer.unref?.()
      return this.successResult(pending, undefined, false)
    }

    const waitMs = clampWait(options.waitMs, DEFAULT_NAV_WAIT_MS, 50, MAX_NAV_WAIT_MS)
    return await new Promise<NavigateResult>((resolve) => {
      pending.resolve = resolve
      pending.deadlineTimer = setTimeout(() => this.settleTimeout(pending), waitMs)
      pending.deadlineTimer.unref?.()
      try {
        this.tryDispatch(pending)
      } catch (error) {
        this.finishPending(pending, this.failure(navId, action, source, internalError(error)))
      }
    })
  }

  /**
   * ui.navigate.next：客户端入口层的长轮询。无意图时挂起至 waitMs 后返回 intent:null。
   * waitMs 经 clampWait(_, DEFAULT_NEXT_WAIT_MS, 50, MAX_NEXT_WAIT_MS)：上限 5s，保证 DSH Desktop
   * 官方更新的 update-tasks lock（10s 排空在途 /api）能在期限内等到这条请求返回。
   */
  async nextNavigation(input: NavigationClientInput): Promise<NavigationNextResult> {
    const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : ''
    if (!clientId) {
      return { ok: false, error: errorOf('invalid_params', '缺少 clientId。', '客户端入口每次长轮询带上随机 clientId。') }
    }
    const client = this.touchClient({ ...input, clientId })
    this.tryDispatchAll()
    while (client.offers.length > 0) {
      const offeredNavId = client.offers.shift()!
      const offered = this.pending.get(offeredNavId)
      if (offered && !offered.settled) return { ok: true, intent: offered.intent }
    }
    if (client.waiter) {
      const previous = client.waiter
      client.waiter = undefined
      clearTimeout(previous.timer)
      previous.resolve(null)
    }
    const waitMs = clampWait(input.waitMs, DEFAULT_NEXT_WAIT_MS, 50, MAX_NEXT_WAIT_MS)
    return await new Promise<NavigationNextResult>((resolve) => {
      let timer: ReturnType<typeof setTimeout>
      const resolveWith = (intent: NavigationIntent | null) => {
        clearTimeout(timer)
        if (client.waiter && client.waiter.resolve === resolveWith) client.waiter = undefined
        resolve({ ok: true, intent })
      }
      timer = setTimeout(() => resolveWith(null), waitMs)
      timer.unref?.()
      client.waiter = { resolve: resolveWith, timer }
    })
  }

  /** ui.navigate.ack：结算一次导航；同 navId 重复 ack 返回原结算结果（幂等）。 */
  async ackNavigation(input: NavigateAckInput): Promise<NavigateResult> {
    const navId = typeof input?.navId === 'string' ? input.navId.trim() : ''
    if (!navId) {
      return this.failure('', '', 'agent', errorOf('invalid_params', '缺少 navId。', 'ui.navigate 返回的 navId。'))
    }
    const already = this.settled.get(navId)
    if (already) return already.result
    const pending = this.pending.get(navId)
    if (!pending) {
      return this.failure(navId, '', 'agent', errorOf(
        'invalid_params',
        '导航意图不存在或已过期。',
        '重新发起一次导航。',
      ))
    }
    this.clearPendingTimers(pending)
    let result: NavigateResult
    if (input.ok === true) {
      const clientId = typeof input.clientId === 'string' && input.clientId
        ? input.clientId
        : pending.clientId ?? pending.offeredTo
      const client = clientId ? this.clients.get(clientId) : undefined
      result = this.successResult(pending, client, true, normalizeWarnings(input.warnings))
    } else {
      result = this.failure(pending.navId, pending.action, pending.source, errorOf(
        'apply_failed',
        clip(input.error || '客户端应用导航失败。', 300),
        '可重新发起；若持续失败，确认 DSH 窗口在正常状态。',
      ))
    }
    this.finishPending(pending, result)
    return result
  }

  dispose(): void {
    for (const client of this.clients.values()) {
      if (client.waiter) {
        clearTimeout(client.waiter.timer)
        client.waiter.resolve(null)
        client.waiter = undefined
      }
    }
    this.clients.clear()
    for (const pending of [...this.pending.values()]) {
      this.clearPendingTimers(pending)
      if (!pending.settled) {
        pending.settled = true
        pending.resolve?.(this.failure(pending.navId, pending.action, pending.source, errorOf(
          'client_timeout',
          'AlFlow 工作台服务已停用，导航未完成。',
          '重新启用插件后再试。',
        )))
      }
    }
    this.pending.clear()
    this.settled.clear()
  }

  private failure(navId: string, action: string, source: NavigateSource, error: NavigateError): NavigateResult {
    return { ok: false, navId, action, applied: false, source, error }
  }

  private successResult(
    pending: PendingNavigation,
    client: ClientRecord | undefined,
    applied: boolean,
    warnings?: string[],
  ): NavigateResult {
    return {
      ok: true,
      navId: pending.navId,
      action: pending.action,
      applied,
      source: pending.source,
      ...(client ? { panel: client.shell === 'workbench' ? ('workbench' as const) : ('sidebar' as const) } : {}),
      ...(client ? { projectSwitched: this.projectSwitched(pending, client) } : {}),
      ...(pending.targetProjectId ? { projectId: pending.targetProjectId } : {}),
      ...(pending.targetWorkspaceId ? { workspaceId: pending.targetWorkspaceId } : {}),
      view: pending.view,
      ...(pending.ticket ? { ticket: pending.ticket } : {}),
      ...(pending.status ? { status: pending.status } : {}),
      ...(warnings && warnings.length > 0 ? { warnings } : {}),
    }
  }

  private projectSwitched(pending: PendingNavigation, client: ClientRecord): boolean {
    if (!pending.targetProjectId) return false
    if (client.projectId) return client.projectId !== pending.targetProjectId
    if (client.workspaceId && pending.targetWorkspaceId) return client.workspaceId !== pending.targetWorkspaceId
    return false
  }

  private clearPendingTimers(pending: PendingNavigation): void {
    if (pending.offerTimer) clearTimeout(pending.offerTimer)
    if (pending.deadlineTimer) clearTimeout(pending.deadlineTimer)
    if (pending.cleanupTimer) clearTimeout(pending.cleanupTimer)
    pending.offerTimer = undefined
    pending.deadlineTimer = undefined
    pending.cleanupTimer = undefined
  }

  private finishPending(pending: PendingNavigation, result: NavigateResult): void {
    if (pending.settled) return
    pending.settled = true
    this.clearPendingTimers(pending)
    this.pending.delete(pending.navId)
    // 结算后把未消费的投递也从客户端队列里摘掉（超时 / 幂等 ack 都走这里）。
    for (const client of this.clients.values()) {
      const index = client.offers.indexOf(pending.navId)
      if (index >= 0) client.offers.splice(index, 1)
    }
    this.settled.set(pending.navId, { result, at: this.now() })
    while (this.settled.size > MAX_SETTLED) {
      const first = this.settled.keys().next().value
      if (!first) break
      this.settled.delete(first)
    }
    pending.resolve?.(result)
  }

  private expirePending(navId: string): void {
    const pending = this.pending.get(navId)
    if (!pending) return
    this.clearPendingTimers(pending)
    pending.settled = true
    this.pending.delete(navId)
  }

  private settleTimeout(pending: PendingNavigation): void {
    if (pending.settled) return
    const connected = [...this.clients.values()].filter((client) => this.now() - client.lastSeen <= CLIENT_STALE_MS)
    const message = connected.length === 0
      ? '没有可用的 DSH 窗口：当前没有客户端在等待导航。'
      : '已把导航发给 DSH 窗口，但没有收到客户端应用确认（超时）。'
    this.finishPending(pending, this.failure(
      pending.navId,
      pending.action,
      pending.source,
      errorOf('client_timeout', message, '稍后重试；确认 DSH 窗口已打开。'),
    ))
  }

  private touchClient(input: NavigationClientInput): ClientRecord {
    const existing = this.clients.get(input.clientId)
    let record: ClientRecord
    if (existing) {
      record = existing
      if (input.visible !== undefined) record.visible = input.visible
      if (input.focused !== undefined) record.focused = input.focused
      if (input.panelMounted !== undefined) record.panelMounted = input.panelMounted
      if (input.shell !== undefined) record.shell = input.shell
      if (input.projectId !== undefined) record.projectId = input.projectId
      if (input.workspaceId !== undefined) record.workspaceId = input.workspaceId
      record.lastSeen = this.now()
    } else {
      record = {
        clientId: input.clientId,
        visible: input.visible === true,
        focused: input.focused === true,
        panelMounted: input.panelMounted === true,
        shell: input.shell === 'workbench' ? 'workbench' : 'sidebar',
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
        lastSeen: this.now(),
        offers: [],
      }
      this.clients.set(input.clientId, record)
    }
    this.pruneClients()
    return record
  }

  private pruneClients(): void {
    const cutoff = this.now() - CLIENT_STALE_MS
    for (const [clientId, client] of this.clients) {
      if (!client.waiter && client.offers.length === 0 && client.lastSeen < cutoff) this.clients.delete(clientId)
    }
  }

  private tryDispatchAll(): void {
    for (const pending of [...this.pending.values()]) {
      if (!pending.settled && pending.source === 'agent' && !pending.offeredTo) this.tryDispatch(pending)
    }
  }

  private tryDispatch(pending: PendingNavigation): void {
    if (pending.settled || pending.source !== 'agent' || pending.offeredTo) return
    const candidates = [...this.clients.values()].filter((client) => !pending.attempted.has(client.clientId))
    const invalid = candidates.filter((client) => client.shell === 'workbench' && !client.panelMounted)
    const valid = candidates.filter((client) => !(client.shell === 'workbench' && !client.panelMounted))
    if (valid.length === 0) {
      if (invalid.length > 0) {
        this.finishPending(pending, this.failure(
          pending.navId,
          pending.action,
          pending.source,
          errorOf(
            'panel_unavailable',
            '当前 DSH 壳没有可用的右侧栏（旧版工作台面板未打开），无法显示导航。',
            '请先打开 AlFlow 工作台，或换用支持右侧栏的 DSH。',
          ),
        ))
      }
      return
    }
    valid.sort((left, right) => (
      Number(right.focused && right.visible) - Number(left.focused && left.visible)
      || right.lastSeen - left.lastSeen
    ))
    const chosen = valid[0]!
    pending.attempted.add(chosen.clientId)
    pending.offeredTo = chosen.clientId
    if (chosen.waiter) {
      const waiter = chosen.waiter
      chosen.waiter = undefined
      clearTimeout(waiter.timer)
      waiter.resolve(pending.intent)
    } else if (!chosen.offers.includes(pending.navId)) {
      chosen.offers.push(pending.navId)
    }
    pending.offerTimer = setTimeout(() => {
      pending.offerTimer = undefined
      if (pending.settled) return
      if (pending.offeredTo === chosen.clientId) {
        pending.offeredTo = undefined
        const index = chosen.offers.indexOf(pending.navId)
        if (index >= 0) chosen.offers.splice(index, 1)
      }
      this.tryDispatch(pending)
    }, this.offerTimeoutMs)
    pending.offerTimer.unref?.()
  }

  private async buildTicketStatus(
    ticket: Ticket,
    state: Store,
    localDeviceId: string | undefined,
  ): Promise<TicketStatus> {
    const rounds = this.ticketRounds(ticket, state, localDeviceId)
    const activities = state.activities.filter((activity) => activity.ticketId === ticket.id)
    const unreadInbox = (state.inbox ?? []).filter((event) => event.ticketId === ticket.id && isUserPendingMessage(event) && !event.read)
    const children = state.tickets.filter((child) => child.parentId === ticket.id)

    const latestForEvents = rounds
      .filter((round) => round.nodeId === ticket.status && !round.supersededAt)
      .sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0))[0]
    const eventsBySession: Record<string, RoundEvent[] | undefined> = {}
    if (latestForEvents?.sessionId
      && (!latestForEvents.finishedAt || !latestForEvents.verdict)
      && this.deps.readSessionEvents) {
      try {
        eventsBySession[latestForEvents.sessionId] = await this.deps.readSessionEvents(
          latestForEvents.sessionId,
          latestForEvents.finishedAt ? 30_000 : 0,
        )
      } catch {
        eventsBySession[latestForEvents.sessionId] = undefined
      }
    }

    let execution: TicketExecutionStatus | undefined
    if (ticket.executionDeviceId && localDeviceId && ticket.executionDeviceId !== localDeviceId) {
      const deviceName = await this.deps.deviceName?.(ticket.executionDeviceId)
      execution = deriveRemoteExecutionStatus({
        ticket,
        ...(deviceName ? { deviceName } : {}),
      })
    }
    if (!execution) {
      execution = deriveExecutionStatus({
        ticket,
        rounds,
        eventsBySession,
        unreadInbox,
        children,
        obligations: state.obligations,
      })
    }
    const executionView = execution
      ? { kind: execution.kind, label: execution.label, detail: execution.detail }
      : terminalExecution(ticket)

    const phase: TicketStatus['phase'] = ticket.status === 'done'
      ? 'done'
      : ticket.status === 'cancelled'
        ? 'cancelled'
        : ticket.status === 'blocked'
          ? 'blocked'
          : 'active'
    const currentStep = ticket.workflowSteps.find((step) => stepIdOf(step) === ticket.status)
    const node = phase === 'active'
      ? {
          id: currentStep ? stepIdOf(currentStep) : ticket.status,
          title: currentStep?.title || currentStep?.name || ticket.legacyStepLabels?.[ticket.status] || ticket.status,
          isGate: currentStep?.gate === true,
          approvalByUser: currentStep?.approvalBy === 'user',
        }
      : null

    const currentRounds = rounds
      .filter((round) => round.nodeId === ticket.status && !round.supersededAt)
      .sort((left, right) => right.round - left.round || (right.startedAt ?? 0) - (left.startedAt ?? 0))
    const latestRound = currentRounds[0]
    let round: TicketStatusRound | undefined
    if (latestRound) {
      round = {
        node: latestRound.nodeId,
        round: latestRound.round,
        state: roundStateOf(latestRound),
        startedAt: latestRound.startedAt,
        ...(latestRound.finishedAt ? { finishedAt: latestRound.finishedAt } : {}),
        ...(latestRound.summary ? { summary: clip(latestRound.summary, MAX_ROUND_SUMMARY) } : {}),
        ...(latestRound.verdict ? { verdict: latestRound.verdict } : {}),
        ...(latestRound.questions?.length
          ? { questions: latestRound.questions.slice(0, 3).map((question) => clip(question, 200)) }
          : {}),
      }
    }

    const recentRounds: TicketStatusRecentRound[] = [...rounds]
      .sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0) || right.round - left.round)
      .slice(0, MAX_RECENT_ROUNDS)
      .map((candidate) => {
        const stateValue = roundStateOf(candidate)
        return {
          node: candidate.nodeId,
          round: candidate.round,
          label: ROUND_STATE_LABEL[stateValue],
          at: candidate.startedAt,
          ...(candidate.summary ? { summary: clip(candidate.summary, MAX_RECENT_ROUND_SUMMARY) } : {}),
          state: stateValue,
          nodeTitle: nodeTitleOf(ticket, candidate.nodeId),
        }
      })

    const visited = new Set<string>()
    for (const activity of activities) {
      if (activity.type === 'transition' && activity.from) visited.add(activity.from)
    }
    const stepsTotal = ticket.workflowSteps.length
    const stepsDone = ticket.status === 'done'
      ? stepsTotal
      : ticket.workflowSteps.filter((step) => visited.has(stepIdOf(step))).length
    const allChildren = state.tickets.filter((child) => child.parentId === ticket.id && !child.archived)
    const subtasksTotal = allChildren.length
    const subtasksDone = allChildren.filter((child) => child.status === 'done').length

    const needsYou = buildNeedsYou(ticket, unreadInbox, currentStep, executionView.kind)
    const documents = await this.documentsFor(ticket, state, rounds)
    const deliveryTargets = this.deliveryTargetsFor(ticket, state)
    const lastActivity = [...activities].sort((left, right) => right.at - left.at)[0]
    const waitReason = waitReasonOfTicket(ticket, rounds)
    // #70 E2：最后由 <设备> 在 <时间> 推进到 <节点>。
    const latestTransition = [...activities]
      .filter((activity) => activity.type === 'transition')
      .sort((left, right) => right.at - left.at)[0]
    let lastTransition: TicketStatus['lastTransition']
    if (latestTransition) {
      const deviceId = latestTransition.actorDeviceId
      const deviceName = latestTransition.actorDeviceName
        ?? (deviceId ? await this.deps.deviceName?.(deviceId) : undefined)
      lastTransition = {
        ...(deviceId ? { deviceId } : {}),
        ...(deviceName ? { deviceName } : {}),
        at: latestTransition.at,
        ...(latestTransition.from ? { from: latestTransition.from } : {}),
        to: latestTransition.to ?? ticket.status,
        text: `最后由 ${deviceName ?? deviceId ?? latestTransition.actor} 在 ${new Date(latestTransition.at).toISOString()} 推进到 ${latestTransition.to ?? ticket.status}`,
      }
    }

    const status: TicketStatus = {
      ticket: toTicketRef(ticket, state),
      node,
      phase,
      execution: executionView,
      ...(waitReason ? { waitReason } : {}),
      ...(round ? { round } : {}),
      recentRounds,
      progress: {
        stepsDone,
        stepsTotal,
        ...(subtasksTotal > 0 ? { subtasksDone, subtasksTotal } : {}),
      },
      ...(needsYou ? { needsYou } : {}),
      documents,
      deliveryTargets,
      lastActivity: lastActivity
        ? { type: lastActivity.type, at: lastActivity.at, text: clip(lastActivity.text, MAX_LAST_ACTIVITY_TEXT) }
        : { type: 'created', at: ticket.createdAt, text: '创建任务 #' + ticket.number },
      ...(lastTransition ? { lastTransition } : {}),
      updatedAt: ticket.updatedAt,
      version: ticket.version,
    }
    return fitStatusBudget(status)
  }

  private ticketRounds(ticket: Ticket, state: Store, localDeviceId?: string): NodeRoundView[] {
    const agents = this.deps.agents?.()
    return mergeExecutionRecordRounds({
      rounds: roundsWithLiveness(ticket, agents),
      ticket,
      activities: state.activities.filter((activity) => activity.ticketId === ticket.id),
      ...(localDeviceId ? { localDeviceId } : {}),
    })
  }

  private async documentsFor(ticket: Ticket, state: Store, rounds: NodeRoundView[]): Promise<TicketStatusDocument[]> {
    const parts: Array<{ text?: string; source: DocLink['source'] }> = [
      { text: ticket.description, source: 'description' },
    ]
    for (const event of state.inbox ?? []) {
      if (event.ticketId === ticket.id && event.type === 'agent_message') {
        parts.push({ text: event.detail, source: 'message' })
      }
    }
    for (const round of rounds) {
      if (round.summary) parts.push({ text: round.summary, source: 'round' })
    }
    // #96 B5（O6）：Agent 侧 documents 与页面文档清单共用同一套清洗与可打开性过滤，再截断 20 条。
    // #157 N-3 取舍：agent 在本机受信（安全审查 r2），hrefExistsLocally 对绝对路径 / ~/ 只做存在性布尔探测
    // （pathExists，不读内容）；本票不收紧到项目登记根，以免丢掉合法的 /tmp、~/.dsh 等产物引用。
    // 触发条件：代理权限模型收紧（agent 不再视为受信本机执行体 / 沙箱与宿主分离）时另开票收紧。
    // #157 第 4 项：数据源集合沿用既有设计（agent = description + agent_message inbox + round summary），
    // 与 UI 清单只统一清洗 / 可打开性规则；若要求两者清单完全一致，另开票评估。
    const project = state.projects.find((item) => item.id === ticket.projectId)
    const ctx = { refs: project ? repoRefs(ticket, project) : [], existence: new Map<string, boolean>() }
    const openable: DocLink[] = []
    for (const link of cleanDocLinks(collectDocLinks(parts))) {
      const href = link.href.trim()
      if (!href) continue
      if (isUrlHref(href) || !(await docHrefDropReason(href, (candidate) => hrefExistsLocally(ctx, candidate)))) openable.push(link)
    }
    return openable
      .slice(0, MAX_DOCUMENTS)
      .map((link, index) => ({ index, href: link.href, title: link.title, source: link.source }))
  }

  /**
   * #159：open_document 白名单 = 旧 TicketStatus.documents（≤20，保持原样）+ 本票「相关文档」清单里可打开的条目。
   * 同源由宿主注入的清单回调保证（dsh/server.ts 注入的就是面板用的同一清单实现）；未注入 / 清单计算失败时
   * 只回退旧白名单（fail-closed，绝不放行任意路径）。
   */
  private async openableDocumentsFor(
    ticket: Ticket,
    documents: TicketStatusDocument[],
  ): Promise<Array<{ href: string; title: string; source: string }>> {
    const legacy: Array<{ href: string; title: string; source: string }> = documents
      .filter((doc) => isOpenableDocHref(doc.href))
      .map((doc) => ({ href: doc.href, title: doc.title, source: doc.source }))
    if (!this.deps.docEntriesForTicket) return legacy
    let items: Array<{ href: string; title?: string; tier?: string; availability: string; change?: string }>
    try {
      const listed = await this.deps.docEntriesForTicket(ticket.id)
      items = listed.items
    } catch (error) {
      console.warn(`[alflow-workbench] open_document 读取本票文档清单失败，回退 TicketStatus.documents 白名单：${error instanceof Error ? error.message : String(error)}`)
      return legacy
    }
    // 清单明确判定不可打开（denied / missing / deleted / 不安全路径）的 href 不再经旧 documents 兼容放行（AC-02）；
    // 同一 href 只要清单里有一条可打开条目（例如另一个仓库的同名文件）仍放行，最终读取由宿主拉取命令的门禁负责。
    const openable = new Map<string, { href: string; title: string; source: string }>()
    const blocked = new Set<string>()
    for (const item of items) {
      const href = item.href.trim()
      if (!href) continue
      if (!isOpenableDocEntry(item)) {
        blocked.add(href)
        continue
      }
      if (!openable.has(href)) openable.set(href, { href, title: item.title?.trim() || href, source: item.tier ?? 'mention' })
    }
    const out = legacy.filter((doc) => !blocked.has(doc.href) || openable.has(doc.href))
    for (const [href, doc] of openable) {
      if (out.some((candidate) => candidate.href === href)) continue
      out.push(doc)
    }
    return out
  }

  private deliveryTargetsFor(ticket: Ticket, state: Store): TicketStatusDeliveryTarget[] {
    const project = state.projects.find((item) => item.id === ticket.projectId)
    const targets = project?.delivery?.targets ?? []
    return targets.map((target) => ({
      id: target.id,
      label: target.label || target.id,
      ...(target.url ? { url: target.url } : {}),
      status: ticket.delivery?.targets?.[target.id]?.status ?? 'unverified',
      ...(target.environment ? { environment: target.environment } : {}),
    }))
  }

  private async prepareNavigation(
    state: Store,
    input: NavigateInput,
    action: NavigateAction,
    localDeviceId: string | undefined,
  ): Promise<{ ok: true; value: PreparedNavigation } | { ok: false; error: NavigateError }> {
    const projectRef = typeof input.project === 'string' ? input.project.trim() : ''
    let targetProject: Project | undefined
    if (projectRef) {
      const resolvedProject = resolveProjectInState(state, projectRef)
      if (!resolvedProject.ok) return { ok: false, error: resolvedProject.error }
      targetProject = resolvedProject.project
    }
    const ticketRefInput = typeof input.ticket === 'string' ? input.ticket.trim() : ''

    if (action === 'open_ticket') {
      if (!ticketRefInput) {
        return {
          ok: false,
          error: errorOf('invalid_params', 'open_ticket 需要 ticket 参数（任务 id、#编号 或标题）。', '补上 ticket。'),
        }
      }
      const resolved = resolveTicketInState(state, ticketRefInput, targetProject?.id)
      if (!resolved.ok) return { ok: false, error: resolved.error }
      const ticket = state.tickets.find((item) => item.id === resolved.ticket.id)!
      return {
        ok: true,
        value: {
          view: { tab: 'board', detail: true },
          ticket: resolved.ticket,
          status: await this.buildTicketStatus(ticket, state, localDeviceId),
          targetProjectId: resolved.ticket.projectId,
          targetWorkspaceId: workspaceIdOf(state, resolved.ticket.projectId),
        },
      }
    }

    if (action === 'open_board') {
      const view: NavigateView = { tab: 'board' }
      if (input.view !== undefined && input.view !== null && String(input.view) !== '') {
        if (input.view !== 'kanban' && input.view !== 'list') {
          return {
            ok: false,
            error: errorOf('invalid_params', 'open_board 的 view 只能是 kanban 或 list。', '不传则保持当前视图。'),
          }
        }
        view.boardView = input.view
      }
      let ticket: TicketRef | undefined
      if (ticketRefInput) {
        if (targetProject) {
          const inProject = resolveTicketInState(state, ticketRefInput, targetProject.id)
          if (inProject.ok) ticket = inProject.ticket
          else if (inProject.error.code === 'ticket_not_found') {
            const global = resolveTicketInState(state, ticketRefInput)
            if (global.ok) {
              return {
                ok: false,
                error: errorOf(
                  'ticket_not_in_project',
                  '任务 #' + global.ticket.number + '「' + global.ticket.title + '」属于项目「'
                    + global.ticket.projectName + '」，不在目标项目「' + targetProject.name + '」。',
                  '去掉 ticket，或换 project 参数。',
                ),
              }
            }
            return { ok: false, error: inProject.error }
          } else return { ok: false, error: inProject.error }
        } else {
          const resolved = resolveTicketInState(state, ticketRefInput)
          if (!resolved.ok) return { ok: false, error: resolved.error }
          ticket = resolved.ticket
        }
        view.highlightTicket = ticket!.id
      }
      const targetProjectId = targetProject?.id ?? ticket?.projectId
      return {
        ok: true,
        value: {
          view,
          ...(ticket ? { ticket } : {}),
          ...(targetProjectId ? { targetProjectId } : {}),
          ...(workspaceIdOf(state, targetProjectId) ? { targetWorkspaceId: workspaceIdOf(state, targetProjectId) } : {}),
        },
      }
    }

    if (action === 'open_inbox') {
      const view: NavigateView = { tab: 'inbox' }
      let eventProjectId: string | undefined
      if (input.event !== undefined && input.event !== null && String(input.event).trim() !== '') {
        const eventId = String(input.event).trim()
        const event = (state.inbox ?? []).find((item) => item.id === eventId)
        if (!event) {
          return {
            ok: false,
            error: errorOf('event_not_found', '收件箱里没有找到事件「' + eventId + '」。', '先调用 open_inbox 查看收件箱。'),
          }
        }
        const evProjectId = event.projectId
          ?? (event.ticketId ? state.tickets.find((ticket) => ticket.id === event.ticketId)?.projectId : undefined)
        if (targetProject && evProjectId !== targetProject.id) {
          return {
            ok: false,
            error: errorOf(
              'event_not_found',
              '收件箱事件「' + eventId + '」不属于项目「' + targetProject.name + '」。',
              '去掉 project 参数，或确认事件所属项目。',
            ),
          }
        }
        view.event = { id: event.id }
        eventProjectId = evProjectId
      }
      const targetProjectId = targetProject?.id ?? eventProjectId
      return {
        ok: true,
        value: {
          view,
          ...(targetProjectId ? { targetProjectId } : {}),
          ...(workspaceIdOf(state, targetProjectId) ? { targetWorkspaceId: workspaceIdOf(state, targetProjectId) } : {}),
        },
      }
    }

    if (action === 'open_round') {
      if (!ticketRefInput) {
        return {
          ok: false,
          error: errorOf('invalid_params', 'open_round 需要 ticket 参数。', '补上 ticket（以及可选的 node / round）。'),
        }
      }
      const resolved = resolveTicketInState(state, ticketRefInput, targetProject?.id)
      if (!resolved.ok) return { ok: false, error: resolved.error }
      const ticket = state.tickets.find((item) => item.id === resolved.ticket.id)!
      const rounds = this.ticketRounds(ticket, state, localDeviceId)
      let nodeId = ticket.status
      let roundParam: number | undefined
      if (input.round !== undefined && input.round !== null) {
        const parsed = Number(input.round)
        if (!Number.isInteger(parsed) || parsed < 1) {
          return { ok: false, error: errorOf('invalid_params', 'round 必须是 ≥1 的整数。', '不传 round 默认该节点最新一轮。') }
        }
        roundParam = parsed
      }
      if (input.node !== undefined && input.node !== null && String(input.node).trim() !== '') {
        const nodeResolved = resolveNodeId(ticket, rounds, String(input.node))
        if (!nodeResolved.ok) return { ok: false, error: nodeResolved.error }
        nodeId = nodeResolved.nodeId
      }
      const nodeRounds = rounds.filter((candidate) => candidate.nodeId === nodeId).sort((a, b) => a.round - b.round)
      const available = [...new Set(nodeRounds.map((candidate) => candidate.round))].sort((a, b) => a - b)
      const nodeTitle = nodeTitleOf(ticket, nodeId)
      if (nodeRounds.length === 0) {
        return {
          ok: false,
          error: errorOf(
            'round_not_found',
            '任务 #' + ticket.number + '「' + ticket.title + '」的节点「' + nodeTitle + '」还没有任何轮次记录。',
            '先用 alflow_ticket_status 查看 current round / recentRounds。',
            roundCandidates(rounds),
          ),
        }
      }
      const chosen = roundParam === undefined
        ? nodeRounds[nodeRounds.length - 1]
        : nodeRounds.find((candidate) => candidate.round === roundParam)
      if (!chosen) {
        return {
          ok: false,
          error: errorOf(
            'round_not_found',
            '任务 #' + ticket.number + '「' + ticket.title + '」的节点「' + nodeTitle + '」没有第 '
              + roundParam + ' 轮记录；该节点有第 ' + available.join('、') + ' 轮。',
            '改用可用的 round，或先 alflow_ticket_status 查看 recentRounds。',
            available.slice(0, 5).map((roundNumber) => ({ node: nodeId, round: roundNumber })),
          ),
        }
      }
      const roundState = roundStateOf(chosen)
      return {
        ok: true,
        value: {
          view: {
            tab: 'board',
            detail: true,
            round: {
              node: chosen.nodeId,
              round: chosen.round,
              state: roundState,
              label: ROUND_STATE_LABEL[roundState],
            },
          },
          ticket: resolved.ticket,
          status: await this.buildTicketStatus(ticket, state, localDeviceId),
          targetProjectId: resolved.ticket.projectId,
          targetWorkspaceId: workspaceIdOf(state, resolved.ticket.projectId),
        },
      }
    }

    // open_document
    if (!ticketRefInput) {
      return { ok: false, error: errorOf('invalid_params', 'open_document 需要 ticket 参数。', '补上 ticket。') }
    }
    const documentRaw = input.document === undefined || input.document === null ? '' : String(input.document).trim()
    if (!documentRaw) {
      return {
        ok: false,
        error: errorOf(
          'invalid_params',
          'open_document 需要 document 参数（ticket_status.documents 里的 href 或 index）。',
          '先调用 alflow_ticket_status 取 documents。',
        ),
      }
    }
    const resolved = resolveTicketInState(state, ticketRefInput, targetProject?.id)
    if (!resolved.ok) return { ok: false, error: resolved.error }
    const ticket = state.tickets.find((item) => item.id === resolved.ticket.id)!
    const rounds = this.ticketRounds(ticket, state, localDeviceId)
    const documents = await this.documentsFor(ticket, state, rounds)
    // #159：白名单与本票「相关文档」清单同源（含交付产出 / 本任务改动 / 其它引用）；
    // 数字 index 仍只在旧 TicketStatus.documents 里解释（不把清单排序当 index 语义）。
    const openable = await this.openableDocumentsFor(ticket, documents)
    const byIndex = /^\d+$/.test(documentRaw) ? documents.find((doc) => doc.index === Number(documentRaw)) : undefined
    // #159 返修（code-review r2）：index 映射到的 href 必须仍在白名单内。清单判 blocked（denied / missing / deleted / 不安全路径）
    // 的旧条目即使有旧 documents index 也必须拒，不能再经 byIndex 绕开 openableDocumentsFor 的 blocked 过滤（AC-02）。
    const matchedDoc = openable.find((doc) => doc.href === documentRaw)
      ?? (byIndex ? openable.find((doc) => doc.href === byIndex.href) : undefined)
    let href: string
    let title: string
    let source: string
    if (matchedDoc) {
      href = matchedDoc.href
      title = matchedDoc.title
      source = matchedDoc.source
    } else {
      const target = this.deliveryTargetsFor(ticket, state).find((item) => item.url === documentRaw)
      if (!target?.url) {
        return {
          ok: false,
          error: errorOf(
            'document_not_found',
            '「' + clip(documentRaw, 120) + '」不在该任务的可打开文档里；只能打开该票的可打开文档或交付目标 URL。',
            '先调用 alflow_ticket_status 取 documents，或从该票「相关文档」清单取可打开条目，再传 href 或 index。',
          ),
        }
      }
      href = target.url
      title = target.label
      source = 'delivery'
    }
    const openedAs: 'browser' | 'preview' | 'system' = /^https?:/i.test(href)
      ? 'browser'
      : /^mailto:/i.test(href)
        ? 'system'
        : 'preview'
    return {
      ok: true,
      value: {
        view: {
          tab: 'board',
          detail: true,
          document: { href, title, source, openedAs },
        },
        ticket: resolved.ticket,
        targetProjectId: resolved.ticket.projectId,
        targetWorkspaceId: workspaceIdOf(state, resolved.ticket.projectId),
      },
    }
  }
}

function roundCandidates(rounds: NodeRoundView[]): Array<{ node: string; round: number }> {
  return rounds
    .slice()
    .sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0))
    .slice(0, 5)
    .map((round) => ({ node: round.nodeId, round: round.round }))
}

function resolveNodeId(
  ticket: Ticket,
  rounds: NodeRoundView[],
  raw: string,
): { ok: true; nodeId: string } | { ok: false; error: NavigateError } {
  const needle = raw.trim()
  const known = new Map<string, string>()
  for (const step of ticket.workflowSteps) {
    const id = stepIdOf(step)
    if (id) known.set(id, step.title || step.name || id)
  }
  for (const [id, title] of Object.entries(ticket.legacyStepLabels ?? {})) {
    if (!known.has(id)) known.set(id, title)
  }
  for (const round of rounds) {
    if (!known.has(round.nodeId)) known.set(round.nodeId, nodeTitleOf(ticket, round.nodeId))
  }
  if (known.has(needle)) return { ok: true, nodeId: needle }
  const lower = needle.toLowerCase()
  const exactCaseInsensitive = [...known.entries()].filter(([id]) => id.toLowerCase() === lower)
  if (exactCaseInsensitive.length === 1) return { ok: true, nodeId: exactCaseInsensitive[0]![0] }
  const exactTitle = [...known.entries()].filter(([, title]) => title.trim().toLowerCase() === lower)
  if (exactTitle.length === 1) return { ok: true, nodeId: exactTitle[0]![0] }
  const matches = [...known.entries()].filter(([id, title]) => (
    id.toLowerCase().includes(lower) || title.toLowerCase().includes(lower)
  ))
  if (matches.length === 1) return { ok: true, nodeId: matches[0]![0] }
  if (matches.length > 1) {
    return {
      ok: false,
      error: errorOf(
        'round_not_found',
        '节点引用「' + needle + '」匹配到多个节点：' + matches.slice(0, 5).map(([, title]) => title).join('、') + '。',
        '请用节点 id 精确指定。',
        roundCandidates(rounds),
      ),
    }
  }
  return {
    ok: false,
    error: errorOf(
      'round_not_found',
      '任务 #' + ticket.number + '「' + ticket.title + '」里没有节点「' + needle + '」。',
      '节点 id / 标题见 alflow_ticket_status 的 node。',
      roundCandidates(rounds),
    ),
  }
}

function buildNeedsYou(
  ticket: Ticket,
  unreadInbox: Array<{ id: string; type: string; kind?: string; detail: string; title?: string; createdAt: number }>,
  currentStep: Ticket['workflowSteps'][number] | undefined,
  executionKind: string,
): TicketStatusNeedsYou | undefined {
  const items: TicketStatusNeedsYouItem[] = []
  const ordered = [...unreadInbox].sort((left, right) => right.createdAt - left.createdAt)
  for (const event of ordered) {
    if (event.type === 'user_action_required') {
      const detail = event.detail ?? ''
      items.push({
        type: classifyUserAction(detail),
        title: clip(detail.replace(/^等待用户决策[:：]\s*/, ''), 60),
        detail: clip(detail, 300),
        inboxEventId: event.id,
      })
    } else if (event.type === 'agent_message' && (event.kind === 'feedback' || event.kind === 'review')) {
      items.push({
        type: 'message',
        title: clip(event.title || clip(event.detail, 60), 60),
        detail: clip(event.detail, 300),
        inboxEventId: event.id,
      })
    }
  }
  for (const question of ticket.openQuestions ?? []) {
    if (question.resolvedAt || question.repliedAt) continue
    if (question.nodeId && question.nodeId !== ticket.status) continue
    items.push({
      type: 'question',
      title: clip(question.question, 60),
      detail: clip(question.question, 300),
    })
  }
  const isUserGate = currentStep?.approvalBy === 'user'
    || (currentStep?.gate === true && !currentStep.assigneeRole)
  if (isUserGate && executionKind === 'waiting_feedback' && items.length === 0) {
    const isRelease = currentStep?.approvalKind === 'release'
    items.push({
      type: isRelease ? 'approval' : 'acceptance',
      title: isRelease ? '等待你审批发布' : '等待你验收',
      detail: isRelease ? '当前节点需要你审批正式发布。' : '当前节点需要你确认验收通过 / 不通过。',
    })
  }
  if (items.length === 0) return undefined
  return { count: items.length, items: items.slice(0, MAX_NEEDS_YOU) }
}

/** 工厂：server 在 apply() 里创建并 ctx.provide(ALFLOW_WORKBENCH_SERVICE, ...)。 */
export function createAlflowWorkbenchService(deps: AlflowWorkbenchDeps): AlflowWorkbenchService {
  return new AlflowWorkbenchService(deps)
}
