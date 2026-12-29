// client ↔ host 的唯一通道：/api/alflow/state（读）和 /api/alflow/command（写，按 op 分发）。
import type {
  Activity,
  DeliverableKind,
  DeliveryTarget,
  DeliveryTargetState,
  EnvLease,
  EnvTemplate,
  ExecutionRecord,
  ExecMode,
  InboxEvent,
  ModeApplication,
  Priority,
  Project,
  ProjectDeliveryConfig,
  ProjectType,
  RemoteExecutionStatus,
  Store,
  Ticket,
  TicketDeliveryState,
  TicketExecutionKind,
  WorkbenchSettings,
  WorkflowDef,
} from '../src/domain/types'
export { formatBytes, MODE_LABEL } from '../src/domain/types'
import { findStep, stepIdOf } from '../src/domain/workflow'
import { legalTargets, remainingSteps } from '../src/domain/transition'
import { declaredCompletionModes } from '../src/domain/completion'
import {
  childBucket,
  childDeliveryLabel,
  childProgress,
  isDeliveryStep,
  unarchivedChildren,
  type ChildBucket,
  type ChildProgress,
} from '../src/domain/subtask'
import { isUserGateTicket as isUserGateStep } from '../src/domain/subtask'
import type { LiveNode, TranscriptItem } from '../src/host/surface'

export { childBucket, childDeliveryLabel, childProgress, isDeliveryStep, parentDeliveryBadge, CHILD_BUCKET_LABEL, INTEGRATION_SKIP_CONTAINED } from '../src/domain/subtask'
export type { ChildBucket, ChildProgress } from '../src/domain/subtask'

export type {
  Activity,
  DeliverableKind,
  DeliveryTarget,
  DeliveryTargetState,
  EnvLease,
  EnvTemplate,
  ExecMode,
  InboxEvent,
  ModeApplication,
  Priority,
  Project,
  ProjectDeliveryConfig,
  ProjectType,
  Store,
  Ticket,
  TicketDeliveryState,
  ExecutionRecord,
  RemoteExecutionStatus,
  TicketExecutionKind,
  WorkbenchSettings,
  WorkflowDef,
}
export type { LiveNode, Transcript, TranscriptItem } from '../src/host/surface'
export type { NodeRoundView } from '../src/host/rounds'
export type { StopStatus, StopStatusKind } from '../src/host/stop-status'
import type { StopStatusKind } from '../src/host/stop-status'
import type { RuntimeEffect, RuntimeRun } from '../src/runtime/types'
import type { RecoverySummary } from '../src/runtime/recovery'
import type { HotUpdateManifest } from '../src/runtime/hot-update'
import type { AutoUpdateStatus } from '../src/runtime/auto-update'

export interface RuntimeView {
  ok?: boolean
  runs: RuntimeRun[]
  effects: RuntimeEffect[]
  recoveries: RecoverySummary | null
  update?: HotUpdateManifest
  autoUpdate?: AutoUpdateStatus
  error?: { message: string }
}

/** 会话里的可见回复：assistant 的文字块；思考、工具调用和输出单独作为过程步骤折叠。 */
export function keyOutputItems(items: TranscriptItem[]): TranscriptItem[] {
  return items.filter((it) => it.kind === 'text')
}

/** 工作步骤：任务、思考、工具调用和输出。沿用 DSH 会话的折叠方式，默认不直接铺开。 */
export function processStepItems(items: TranscriptItem[]): TranscriptItem[] {
  return items.filter((it) => it.kind !== 'text')
}

/** 工作步骤的一行摘要，例如「12 次工具调用 · 8 条思考」；不展示实现词或原始步骤数量。 */
export function processStepSummary(items: TranscriptItem[]): string {
  const steps = processStepItems(items)
  const reasoning = steps.filter((it) => it.kind === 'reasoning').length
  const tools = steps.filter((it) => it.kind === 'tool').length
  const results = steps.filter((it) => it.kind === 'result').length
  const parts: string[] = []
  if (tools) parts.push(`${tools} 次工具调用`)
  if (reasoning) parts.push(`${reasoning} 条思考`)
  if (!tools && results) parts.push(`${results} 条输出`)
  if (!parts.length && steps.some((it) => it.kind === 'task')) parts.push('任务说明')
  return parts.join(' · ')
}

const CONVERSATION_TOOL_LABEL: Record<string, string> = {
  read: '读取文件',
  read_image: '读取图片',
  grep: '搜索',
  glob: '搜索',
  write: '写入文件',
  edit: '编辑文件',
  apply_patch: '编辑文件',
  bash: '运行命令',
  pwsh: '运行命令',
  exec_command: '运行命令',
  write_stdin: '运行命令',
  run_code: '运行代码',
  cua_run_code: '运行代码',
  web_search: '搜索网页',
  web_fetch: '访问网页',
  subagent: '子智能体',
  todo_write: '更新计划',
  create_goal: '创建目标',
  update_goal: '更新目标',
  get_goal: '查看目标',
  ask_user_question: '提问',
  request_user_input: '提问',
}

/** 把工具名换成 DSH 会话里的通用动作标题；未知工具统一叫「工具调用」，不把内部名字直接显示给用户。 */
export function conversationToolLabel(tool: string | undefined, summary = ''): string {
  const name = tool?.trim() ?? ''
  if (!name || name === 'run_code' || name === 'cua_run_code') {
    const nested = summary.trim().match(/(?:^|[^\w])tools\.([A-Za-z0-9_]+)\s*\(|^(?:[A-Za-z0-9_]+ · )?([A-Za-z0-9_]+)\(/)
    const nestedName = nested?.[1] ?? nested?.[2]
    if (nestedName && CONVERSATION_TOOL_LABEL[nestedName]) return CONVERSATION_TOOL_LABEL[nestedName]!
  }
  if (name && CONVERSATION_TOOL_LABEL[name]) return CONVERSATION_TOOL_LABEL[name]!
  if (name.startsWith('terminal_')) return '运行命令'
  if (name.startsWith('subagent_')) return '子智能体'
  return '工具调用'
}

/** 执行记录统一按时间倒序；同一时间戳保持原始相对顺序。 */
export function newestFirst<T extends { at?: number }>(items: readonly T[]): T[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((left, right) => (right.item.at ?? 0) - (left.item.at ?? 0) || left.index - right.index)
    .map(({ item }) => item)
}

export function executionDeviceLabel(
  deviceNames: Record<string, string> | undefined,
  deviceId: string | undefined,
  fallbackName?: string,
): string {
  return (deviceId ? deviceNames?.[deviceId]?.trim() : undefined) ||
    fallbackName?.trim() ||
    '其他设备'
}

/**
 * 看板卡片上的「已停止」行：没 finishedAt、但 liveNodes 已经判定会话不在宿主里的轮次。
 * 和 runningNodes 互补：一个管「还在跑」，一个管「停了但没回写」。
 */
export function stoppedNodes(ticket: Ticket, live?: Record<string, Record<string, LiveNode>>): Array<[string, LiveNode]> {
  return Object.entries(ticket.nodeSessions ?? {})
    .filter(([, r]) => !r.finishedAt && !r.supersededAt && !r.interruptedAt)
    .filter(([nodeId, r]) => {
      const l = live?.[ticket.id]?.[nodeId]
      if (l?.running === true) return false
      if (r.state === 'ended_no_result') return l?.running === false
      return l?.running === false
    })
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([nodeId, r]) => {
      const l = live?.[ticket.id]?.[nodeId]
      return [
        nodeId,
        l ?? {
          agentName: r.agentName,
          round: r.round,
          sessionId: r.sessionId,
          running: false,
          state: r.state,
          bindPending: r.bindPending,
          stuckReason: r.stuckReason,
          lastLine: '已结束，没有提交结果',
          lastText: '',
          toolCalls: 0,
          errors: 0,
        },
      ]
    })
}

/** M28：任务停住的原因（等用户 / 等环境 / 子代理挂了），只在该显示时给文案。 */
export const WAIT_REASON_LABEL = {
  waiting_human: '等待用户回复',
  waiting_env: '等待测试环境',
  no_agent: '等待派发',
  agent_died: '子代理已结束但未提交结果',
  stuck: '子代理长时间无进展',
  unbound: '子代理正在启动',
  waiting_host: '限流熔断（等待宿主）',
} as const

export function waitReasonOf(ticket: Ticket, live?: Record<string, Record<string, LiveNode>>): string | undefined {
  if (ticket.waitReason) return WAIT_REASON_LABEL[ticket.waitReason]
  if (ticket.env && (ticket.env.status === 'provisioning' || ticket.env.status === 'waiting')) return WAIT_REASON_LABEL.waiting_env
  const open = Object.entries(ticket.nodeSessions ?? {}).filter(([, r]) => !r.finishedAt && !r.supersededAt && !r.interruptedAt)
  if (open.some(([, r]) => r.state === 'stuck')) return WAIT_REASON_LABEL.stuck
  if (open.some(([nodeId, r]) => r.state === 'ended_no_result' && live?.[ticket.id]?.[nodeId]?.running === false)) {
    return WAIT_REASON_LABEL.agent_died
  }
  if (open.some(([nodeId, r]) => (r.bindPending || !r.sessionId) && live?.[ticket.id]?.[nodeId]?.running !== true)) {
    return WAIT_REASON_LABEL.unbound
  }
  if (stoppedNodes(ticket, live).length) return WAIT_REASON_LABEL.agent_died
  return undefined
}

/** 流程页默认显示当前项目绑定的流程；没有绑定时才退回第一个模板。 */
export function resolveFlowTemplateId(
  project: Pick<Project, 'defaultWorkflowId'> | undefined,
  workflows: WorkflowDef[],
): string {
  return project?.defaultWorkflowId ?? workflows[0]?.templateId ?? ''
}

export interface TicketStopBadge {
  kind: StopStatusKind
  label: string
  detail: string
}

export type { TicketExecutionStatus } from '../src/host/stop-status'
export { AGENT_MESSAGE_UNREAD_MAX } from '../src/domain/types'
import type { TicketExecutionStatus } from '../src/host/stop-status'

/** 看板 / 列表 / 详情共用的执行状态；服务端 deriveExecutionStatus 是唯一事实来源。 */
export type TicketExecutionBadge = TicketExecutionStatus

/**
 * 看板/列表统一执行状态：运行中 / 等待回复 / 等待环境 / 等待子任务 / 等待推进 / 待派发 / 异常停止。
 * 只把真正的 stopped/error 归入「异常停止」，等待类状态保持独立，不伪装成异常。
 */
export function toExecutionBadge(badge: TicketStopBadge | undefined): TicketExecutionBadge | undefined {
  if (!badge) return undefined
  if (badge.kind === 'waiting_feedback') return { kind: 'waiting_feedback', label: '等待回复', detail: badge.detail }
  if (badge.kind === 'waiting_env') return { kind: 'waiting_env', label: '等待环境', detail: badge.detail }
  if (badge.kind === 'stopped') return { kind: 'stopped', label: '已停止', detail: badge.detail }
  return { kind: 'error_blocked', label: '异常停止', detail: badge.detail }
}

/**
 * 列表与看板统一使用的停止/异常状态徽章（纯硬信号，与详情页 stop-status.ts 保持一致）：
 * waiting_feedback（待用户反馈） / waiting_env（等待环境） / error_blocked（异常阻塞） / stopped（已停止）。
 */
export function ticketStopBadge(
  ticket: Ticket,
  liveNodes?: Record<string, LiveNode>,
  unreadInbox?: InboxEvent[],
  now: number = Date.now(),
): TicketStopBadge | undefined {
  if (ticket.status === 'done' || ticket.status === 'cancelled') return undefined
  const openEntries = Object.entries(ticket.nodeSessions ?? {}).filter(([, r]) => !r.finishedAt && !r.supersededAt)
  const currentRef = ticket.nodeSessions?.[ticket.status]

  // 1) 待用户反馈（硬信号）
  const feedbackMsg = (unreadInbox ?? [])
    .filter((e) => !e.read && e.type === 'agent_message' && (e.kind === 'feedback' || e.kind === 'review'))
    // 只认当前节点、当前轮次开始之后的留言；旧节点 / 旧轮次的 feedback 不能一直顶在新任务上。
    .filter((e) => !currentRef || !e.nodeId || e.nodeId === ticket.status)
    .filter((e) => !currentRef || e.createdAt >= (currentRef.startedAt ?? 0))
    .sort((a, b) => b.createdAt - a.createdAt)[0]
  if (feedbackMsg) {
    return { kind: 'waiting_feedback', label: '待用户反馈', detail: feedbackMsg.title || feedbackMsg.detail.slice(0, 180) }
  }
  if (ticket.waitReason === 'waiting_human') {
    const pendingQuestion = ticket.openQuestions
      ?.filter((question) => !question.resolvedAt && !question.repliedAt)
      .find((question) => !question.nodeId || question.nodeId === ticket.status)
    const userAction = (unreadInbox ?? [])
      .filter((event) => !event.read && event.type === 'user_action_required')
      .sort((left, right) => right.createdAt - left.createdAt)[0]
    return {
      kind: 'waiting_feedback',
      label: '待用户反馈',
      detail: pendingQuestion?.question.slice(0, 180)
        || userAction?.detail.replace(/^等待用户决策[：:]\s*/, '').slice(0, 180)
        || '等待确认或回复',
    }
  }
  for (const [nodeId] of openEntries) {
    const l = liveNodes?.[nodeId]
    if (l?.stopKind === 'waiting_feedback') {
      return { kind: 'waiting_feedback', label: l.stopLabel || '待用户反馈', detail: l.stopDetail || '等待确认或回复' }
    }
  }

  // 2) 等待环境
  if (ticket.env?.status === 'waiting' || ticket.env?.status === 'provisioning') {
    return {
      kind: 'waiting_env',
      label: '等待环境',
      detail: ticket.env?.status === 'provisioning' ? '测试环境准备中' : '排队等待测试环境',
    }
  }

  // 3) 异常阻塞（硬信号）
  if (ticket.worktree?.setupFailed) {
    return { kind: 'error_blocked', label: '异常阻塞', detail: '环境初始化（setup）失败' }
  }
  if (ticket.status === 'blocked') {
    return { kind: 'error_blocked', label: '异常阻塞', detail: '任务已阻塞' }
  }
  for (const [nodeId, r] of openEntries) {
    const l = liveNodes?.[nodeId]
    if (l?.stopKind === 'error_blocked') {
      return { kind: 'error_blocked', label: l.stopLabel || '异常阻塞', detail: l.stopDetail || '执行异常' }
    }
    if (r.state === 'stuck' || l?.state === 'stuck') {
      return { kind: 'error_blocked', label: '异常阻塞', detail: l?.stuckReason || r.stuckReason || '子代理卡住' }
    }
    if (r.bindPending || !r.sessionId) {
      // 刚派发、子代理还在创建/绑定的短窗口不算异常；超过 60s 仍未绑定才升级为异常阻塞。
      if (now - (r.startedAt ?? 0) < 60_000) continue
      return { kind: 'error_blocked', label: '异常阻塞', detail: '子代理超过 1 分钟仍未启动' }
    }
  }

  // 4) 已停止（正常/外部中断）
  for (const [nodeId, r] of openEntries) {
    const l = liveNodes?.[nodeId]
    if (r.interruptedAt) {
      return { kind: 'stopped', label: '已停止', detail: '执行已被中断' }
    }
    if (r.state === 'ended_no_result') {
      // live 还没回来时先不判死；live 说在跑就按运行中处理，只有 live 明确 running=false 才算停止。
      if (l?.running === true || l === undefined) continue
      return { kind: 'stopped', label: '已停止', detail: 'DSH 重启中断' }
    }
    if (l?.stopKind === 'stopped' || l?.running === false) {
      return {
        kind: 'stopped',
        label: l?.stopLabel || '已停止',
        detail: l?.stopDetail || 'DSH 重启中断',
      }
    }
  }

  return undefined
}

/** ticket.modeStatus 的返回：任务当前执行模式 + 各会话 plan / goal 的实际状态。 */
export interface ModeStatusView {
  execMode: ExecMode
  sessions: Array<{
    sessionId: string
    nodeId?: string
    label: string
    live: boolean
    status?: 'idle' | 'running'
    plan: { active: boolean } | null
    goal: { id: string; revision: number; objective: string; phase: 'active' | 'paused' | 'blocked' | 'complete'; roundsStarted: number; maxGoalRounds: number; activation: 'armed' | 'disarmed' } | null
    applied?: ModeApplication
  }>
}

/** #102 · C（PRD D4）：执行记录里一轮的状态标签配色——终态票一律中性色，非终态票保持原配色。 */
export function roundStatusColor(input: {
  ticketStatus: string
  isStuck: boolean
  isSuperseded: boolean
  isInterrupted: boolean
  isStopped: boolean
  isRunning: boolean
  isUnbound: boolean
  isRecordOnly: boolean
}): string {
  if (input.ticketStatus === 'done' || input.ticketStatus === 'cancelled') return 'var(--af-text-2)'
  if (input.isStuck) return 'var(--af-danger)'
  if (input.isSuperseded || input.isInterrupted || input.isStopped) return 'var(--af-warn)'
  if (input.isRunning || input.isUnbound) return 'var(--af-accent)'
  if (input.isRecordOnly) return 'var(--af-text-2)'
  return 'var(--af-ok)'
}

/** 该票有没结束的轮次（含还没绑定会话的）：用来决定要不要轮询 liveNodes，真正在不在跑看 liveNodes 的 running。 */
export function hasRunningNode(ticket: Ticket): boolean {
  return Object.values(ticket.nodeSessions ?? {}).some(
    (r) => !r.finishedAt && !r.supersededAt && !r.interruptedAt,
  )
}

/**
 * 看板卡片上的运行行：以票的状态为准（live 没到之前也显示），live 到了就用它的最新一行和解析后的 sessionId；
 * liveNodes 已经判定会话不在了（running=false）的轮次不再显示，避免「子代理早就没了，卡片还写运行中」。
 * 返回按 nodeId 排序，方便渲染稳定。
 */
export function runningNodes(ticket: Ticket, live?: Record<string, Record<string, LiveNode>>): Array<[string, LiveNode]> {
  return Object.entries(ticket.nodeSessions ?? {})
    .filter(([, r]) => !r.finishedAt && !r.supersededAt && !r.interruptedAt)
    .filter(([nodeId, r]) => {
      const l = live?.[ticket.id]?.[nodeId]
      if (l?.running === false) return false
      if (r.state === 'ended_no_result') return l?.running === true
      return true
    })
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([nodeId, r]) => {
      const l = live?.[ticket.id]?.[nodeId]
      return [
        nodeId,
        l ?? {
          agentName: r.agentName,
          round: r.round,
          sessionId: r.sessionId,
          running: true,
          state: r.state,
          bindPending: r.bindPending,
          stuckReason: r.stuckReason,
          lastLine:
            r.state === 'stuck'
              ? `卡住：${r.stuckReason ?? '长时间没有进展'}`
              : r.bindPending || !r.sessionId
                ? '正在启动子代理…'
                : '正在生成回复…',
          lastText: '',
          toolCalls: 0,
          errors: 0,
        },
      ]
    })
}

/**
 * gate 节点上按「审查结论」过滤可点的流转按钮：
 * fail 只留打回边（+ 系统态），pass 不留打回边。老票的快照没有打回边（没有 kind=reject）时不过滤，保持原行为。
 */
export function gateTargets(edges: Ticket['workflowEdges'], status: string, targets: string[], verdict: 'pass' | 'fail'): string[] {
  const reject = new Set(edges.filter((e) => e.from === status && e.kind === 'reject').map((e) => e.to))
  if (reject.size === 0) return targets
  return targets.filter((to) => (verdict === 'fail' ? reject.has(to) || SYSTEM_COLUMNS.includes(to) : !reject.has(to)))
}

export interface StateResponse {
  ok: boolean
  revision?: number
  state?: Store
  unchanged?: boolean
  projectId?: string
  error?: { code?: string; message: string }
}

export interface CommandResponse<T = unknown> {
  ok: boolean
  result?: T
  error?: { code?: string; message: string }
}

export type HostFailureKind = 'auth' | 'unavailable' | 'forbidden' | 'protocol' | 'offline' | 'network' | 'unknown'

/**
 * 宿主/传输层失败：和业务错误（HTTP 200 但 ok:false）区分开，
 * 让界面能判断「首次加载没拿到数据」到底是登录态、宿主关闭还是返回损坏，
 * 而不是把所有失败都当成「没有项目」。
 */
export class HostRequestError extends Error {
  readonly kind: Exclude<HostFailureKind, 'network' | 'unknown'>
  readonly status?: number
  readonly retryable: boolean

  constructor(
    message: string,
    details: { kind: Exclude<HostFailureKind, 'network' | 'unknown'>; status?: number; retryable?: boolean },
  ) {
    super(message)
    this.name = 'HostRequestError'
    this.kind = details.kind
    this.status = details.status
    this.retryable = details.retryable ?? false
  }
}

export interface HostFailureInfo {
  kind: HostFailureKind
  message: string
  retryable: boolean
  status?: number
}

/** 把一次读取失败归类；首次加载、自动重连和是否入问题账本都用这一套判断。 */
export function hostFailureInfo(error: unknown): HostFailureInfo {
  if (error instanceof HostRequestError) {
    return {
      kind: error.kind,
      message: error.message,
      retryable: error.retryable,
      ...(error.status !== undefined ? { status: error.status } : {}),
    }
  }
  const message = error instanceof Error ? error.message : String(error ?? '')
  if (error instanceof TypeError) {
    // fetch 自身拒绝（宿主进程不在、切网、睡眠唤醒后的连接重置）。
    return { kind: 'network', message: '无法连接本地 DSH 宿主。', retryable: true }
  }
  return { kind: 'unknown', message: message || '读取工作台失败。', retryable: false }
}

function hostStatusError(status: number, action: string, body?: string): HostRequestError {
  if (status === 401) {
    return new HostRequestError('宿主登录态暂不可用（HTTP 401），正在自动重连。', { kind: 'auth', status, retryable: true })
  }
  if (status === 403) {
    return new HostRequestError('本地 DSH 宿主拒绝了这次请求（HTTP 403）。', { kind: 'forbidden', status, retryable: false })
  }
  if (status === 503) {
    return new HostRequestError('本地 DSH 宿主暂时不可用（HTTP 503），正在自动重连。', { kind: 'unavailable', status, retryable: true })
  }
  if (status >= 500) {
    // 网关/代理返回的 HTML 错误页沿用原来的可执行提示；不要把它误报成登录失效。
    return new HostRequestError(
      body && !/^\s*</.test(body) ? `${action}失败（HTTP ${status}）。` : `DSH 返回了无法解析的响应（HTTP ${status}）。请完整重启 DSH Desktop。`,
      { kind: 'unavailable', status, retryable: true },
    )
  }
  return new HostRequestError(`${action}失败（HTTP ${status}）。`, { kind: 'protocol', status, retryable: false })
}

export async function readJsonResponse<T>(r: Response, action: string): Promise<T> {
  if (!(r as unknown as { text?: unknown }).text && typeof (r as unknown as { json?: unknown }).json === 'function') {
    return await (r as unknown as { json(): Promise<T> }).json()
  }
  if (typeof r.text !== 'function') throw new Error(`${action}失败：宿主返回了无法识别的响应。`)
  const text = await r.text()
  if (!r.ok) {
    // DSH 准入层拒绝时返回纯文本（401 unauthorized / 403 forbidden / 503 authentication unavailable）；
    // 插件自己的业务错误始终是 JSON 信封，不能把前者被 JSON.parse 吞成「宿主返回无法解析」。
    try {
      const parsed = JSON.parse(text) as T
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      // 落到下面的按状态码分类。
    }
    throw hostStatusError(r.status, action, text)
  }
  if (!text.trim()) {
    throw new HostRequestError('本地 DSH 宿主已断开，请完整退出并重新打开 DSH Desktop。', {
      kind: 'offline',
      retryable: true,
    })
  }
  try {
    return JSON.parse(text) as T
  } catch {
    throw new HostRequestError(`DSH 返回了无法解析的响应（HTTP ${r.status}）。请完整重启 DSH Desktop。`, {
      kind: 'protocol',
      status: r.status,
      retryable: true,
    })
  }
}

export async function fetchState(options: {
  projectId?: string
  workspaceId?: string
  revision?: number
  view?: 'board'
} = {}): Promise<StateResponse> {
  const query = new URLSearchParams({ view: options.view ?? 'board' })
  if (options.projectId) query.set('projectId', options.projectId)
  if (!options.projectId && options.workspaceId) query.set('workspaceId', options.workspaceId)
  if (options.revision !== undefined) query.set('revision', String(options.revision))
  const r = await fetch(`/api/alflow/state?${query.toString()}`, { cache: 'no-store' })
  const response = await readJsonResponse<StateResponse & {
    state?: Store & {
      workflowSnapshots?: Record<string, { steps: unknown; edges: unknown }>
    }
  }>(r, '读取工作台')
  if (response.ok === false) {
    const code = response.error?.code
    const kind = code === 'unauthorized' || code === 'unauthenticated'
      ? 'auth'
      : code === 'unavailable' || code === 'store_unavailable'
        ? 'unavailable'
        : 'protocol'
    throw new HostRequestError(response.error?.message ?? '读取工作台失败。', {
      kind,
      status: r.status,
      retryable: true,
    })
  }
  if (!response.unchanged && !response.state) {
    // 没有 state 的「成功」响应不能交给面板当成「没有项目」。
    throw new HostRequestError('宿主返回了空的工作台数据，正在重试。', {
      kind: 'protocol',
      status: r.status,
      retryable: true,
    })
  }
  const snapshots = response.state?.workflowSnapshots
  if (snapshots && response.state) {
    for (const ticket of response.state.tickets as Array<Ticket & { workflowSnapshotId?: string }>) {
      const snapshot = ticket.workflowSnapshotId ? snapshots[ticket.workflowSnapshotId] : undefined
      if (snapshot) {
        ticket.workflowSteps = snapshot.steps as Ticket['workflowSteps']
        ticket.workflowEdges = snapshot.edges as Ticket['workflowEdges']
      }
      delete ticket.workflowSnapshotId
    }
    delete response.state.workflowSnapshots
  }
  return response
}

export async function fetchRuntime(): Promise<RuntimeView> {
  const r = await fetch('/api/alflow/runtime', { cache: 'no-store' })
  return readJsonResponse<RuntimeView>(r, '读取运行状态')
}

const POLL_OPERATIONS = new Set([
  'ui.navigate',
  'ui.navigate.next',
  'ui.navigate.ack',
  'runtime.state',
  'tickets.executionStatuses',
  'tickets.liveNodes',
  'ticket.nodeRounds',
  'inbox.list',
  'roles.list',
  'secrets.list',
  'workflow.get',
  'workbench.checkUpdate',
])


export async function command<T = unknown>(
  payload: unknown,
  options?: { signal?: AbortSignal },
): Promise<CommandResponse<T>> {
  const r = await fetch('/api/alflow/command', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    ...(options?.signal ? { signal: options.signal } : {}),
  })
  return readJsonResponse<CommandResponse<T>>(r, '执行工作台操作')
}

export const SYSTEM_COLUMNS = ['blocked', 'done', 'cancelled']
/** 系统态的中文标签（详情抽屉的迁移按钮、看板列共用）。 */
export const SYSTEM_LABEL: Record<string, string> = { blocked: '阻塞', done: '完成', cancelled: '取消' }

/** 当前节点是否 gate（出边必须带 verdict）。 */
export function isGateStep(steps: Ticket['workflowSteps'], id: string): boolean {
  return findStep(steps, id)?.gate === true
}

/** 当前节点是否等待用户本人：只认流程节点声明的 approvalBy / 无角色 gate，不认固定节点 ID。 */
export function isUserGateTicket(ticket: Pick<Ticket, 'status' | 'workflowSteps'>): boolean {
  return isUserGateStep(ticket)
}

/** 看板列：票的节点快照 ∪ 当前模板节点，再追加系统列。 */
export function boardColumns(tickets: Ticket[], workflows: WorkflowDef[], project?: Project, workflowId?: string): string[] {
  const cols: string[] = []
  // 看板按流程切换：列只来自所选流程的模板 + 这套流程上的票快照，不同流程的列不混在一起（#18）。
  const selected = workflowId ?? resolveFlowTemplateId(project, workflows)
  const sources = ticketsOfWorkflow(tickets, selected, project, workflows).map((t) => t.workflowSteps)
  // 始终并入所选模板的节点：模板改版后新列立即出现（NFR-WF-4），老票保留自己的快照不受影响。
  const wf = workflows.find((w) => w.templateId === selected) ?? (workflowId ? undefined : workflows[0])
  if (wf) sources.unshift(wf.steps)
  for (const steps of sources) {
    for (const step of steps) {
      const id = stepIdOf(step)
      if (id && !cols.includes(id) && !SYSTEM_COLUMNS.includes(id)) cols.push(id)
    }
  }
  return [...cols, ...SYSTEM_COLUMNS.filter((c) => !cols.includes(c))]
}

/**
 * 这套流程上的票（#24 FR-12）。有 workflowId 的票按 workflowId 匹配；
 * 无 workflowId 的老票归到 resolveFlowTemplateId(project, workflows)（项目默认流程，项目缺省时第一套模板），
 * 只在默认流程的看板 / 筛选里出现。纯视图层归属，不写数据。
 */
export function ticketsOfWorkflow(
  tickets: Ticket[],
  workflowId: string,
  project?: Pick<Project, 'defaultWorkflowId'> | undefined,
  workflows?: WorkflowDef[],
): Ticket[] {
  if (!workflowId) return tickets
  const defaultId = project || (workflows && workflows.length)
    ? resolveFlowTemplateId(project, workflows ?? [])
    : ''
  return tickets.filter((t) => (t.workflowId ? t.workflowId === workflowId : !defaultId || defaultId === workflowId))
}

/** 项目登记过的流程（默认流程排第一）；老项目只有默认流程。 */
export function projectWorkflowIds(
  project: Pick<Project, 'defaultWorkflowId' | 'workflowIds'> | undefined,
  workflows: WorkflowDef[],
): string[] {
  const ids = [...(project?.workflowIds ?? [])]
  if (project?.defaultWorkflowId && !ids.includes(project.defaultWorkflowId)) ids.unshift(project.defaultWorkflowId)
  const known = ids.filter((id) => workflows.some((w) => w.templateId === id))
  return known.length ? known : [resolveFlowTemplateId(project, workflows)].filter(Boolean)
}

export function columnLabel(steps: Ticket['workflowSteps'], id: string): string {
  return findStep(steps, id)?.title || findStep(steps, id)?.name || id
}

/** 列标题用的步骤表：当前模板 ∪ 第一张票的快照，保证模板新节点能显示中文名。 */
export function labelSteps(tickets: Ticket[], workflows: WorkflowDef[], project?: Project, workflowId?: string): Ticket['workflowSteps'] {
  const selected = workflowId ?? resolveFlowTemplateId(project, workflows)
  const wf = workflows.find((w) => w.templateId === selected) ?? (workflowId ? undefined : workflows[0])
  const same = ticketsOfWorkflow(tickets, selected, project, workflows)
  return [...(wf?.steps ?? []), ...(same[0]?.workflowSteps ?? [])]
}

/**
 * done 票的展示文案：只按票上记录的数据拼——完成方式名称 + 版本号，或发布记录的版本号；
 * 老票两者都没有就是「完成」。方式名来自票上的记录 / 本票流程的声明，不写死任何方式名。
 */
export function doneLabel(ticket: Ticket, workflows?: WorkflowDef[]): string {
  const base = SYSTEM_LABEL.done ?? '完成'
  if (ticket.status !== 'done') return base
  const completion = ticket.completion
  const version = ticket.releaseRecord?.version ?? completion?.version
  if (completion) {
    const workflow = workflows?.find((w) => w.templateId === ticket.workflowId)
    const modes = declaredCompletionModes(ticket, workflow)
    const name = completion.modeName || modes.find((m) => m.id === completion.modeId)?.name || completion.modeId
    return [base, name, version].filter(Boolean).join(' · ')
  }
  if (ticket.releaseRecord) return [base, version].filter(Boolean).join(' · ')
  return base
}

/**
 * #120 done 票的完成方式紧凑标签（看板卡片 / 列表行 / 详情页头部共用）：
 * - 有 completion：方式名 + 上线版本号（缺省时按 modeId 在本票流程声明里找 name）；
 * - 只有 releaseRecord.version：固定「已上线 · <版本号>」；
 * - 两者都没有 / 非 done：空串，老票保持原样不显示。
 * 文案与 doneLabel 同源（版本号以发布记录为准，没有才用 completion.version），只读票上数据。
 */
export function completionTag(ticket: Ticket, workflows?: WorkflowDef[]): string {
  if (ticket.status !== 'done') return ''
  const base = SYSTEM_LABEL.done ?? '完成'
  const label = doneLabel(ticket, workflows)
  const detail = label.startsWith(`${base} · `) ? label.slice(base.length + 3) : ''
  if (!detail) return ''
  // 老票只有发布记录时 doneLabel 只带版本号；标签要明确标出「已上线」。
  return ticket.completion ? detail : `已上线 · ${detail}`
}

export { declaredCompletionModes }

/**
 * 看板 / 列表可见的票（#30）：默认只显示顶层任务；子任务在「显示子任务」打开、搜索中或被导航定位（open_board）临时展开时才出现。
 * 归档规则沿用；纯 UI 偏好，不改数据。
 */
export function boardVisibleTickets(
  tickets: Ticket[],
  options: { showSubtasks?: boolean; reveal?: boolean; forcedIds?: ReadonlySet<string> } = {},
): Ticket[] {
  const { showSubtasks = false, reveal = false, forcedIds } = options
  if (showSubtasks || reveal) return tickets
  if (!forcedIds?.size) return tickets.filter((t) => !t.parentId)
  return tickets.filter((t) => !t.parentId || forcedIds.has(t.id))
}

/** 父任务的子任务进度（含被看板隐藏的子任务；归档不计）。 */
export function parentProgress(tickets: Ticket[], parentId: string): ChildProgress | undefined {
  const children = unarchivedChildren(tickets, parentId)
  return children.length ? childProgress(children) : undefined
}

/**
 * 列表列：全部模板节点 ∪ 所有票的节点快照 + 系统列。
 * 列表显示全部票（不按流程裁剪），所以列不能只来自某一套流程；空分组不渲染。
 */
export function listColumns(tickets: Ticket[], workflows: WorkflowDef[], project?: Project): string[] {
  const cols: string[] = []
  for (const step of listLabelSteps(tickets, workflows, project)) {
    const id = stepIdOf(step)
    if (id && !cols.includes(id) && !SYSTEM_COLUMNS.includes(id)) cols.push(id)
  }
  return [...cols, ...SYSTEM_COLUMNS.filter((c) => !cols.includes(c))]
}

/** 列表列标题用的步骤表：全部模板（默认流程在前）∪ 所有票的快照，保证任何流程的节点都能显示中文名。 */
export function listLabelSteps(tickets: Ticket[], workflows: WorkflowDef[], project?: Project): Ticket['workflowSteps'] {
  const defaultId = resolveFlowTemplateId(project, workflows)
  const ordered = [...workflows].sort((a, b) => Number(b.templateId === defaultId) - Number(a.templateId === defaultId))
  return [...ordered.flatMap((w) => w.steps), ...tickets.flatMap((t) => t.workflowSteps)]
}

/**
 * 列表「当前节点」筛选的可选项：只来自这些票当前所在的节点，不写死任何节点名。
 * 节点名与列表分组标题同源（票的流程快照 / 模板，系统态用系统态名称）；顺序跟列表分组一致。
 */
export function nodeFilterOptions(tickets: Ticket[], workflows: WorkflowDef[], project?: Project): Array<{ id: string; name: string }> {
  const steps = listLabelSteps(tickets, workflows, project)
  const present = new Set<string>()
  for (const t of tickets) if (t.status) present.add(t.status)
  const columns = listColumns(tickets, workflows, project)
  const ordered = columns.filter((id) => present.has(id))
  const rest = [...present].filter((id) => !columns.includes(id))
  return [...ordered, ...rest].map((id) => ({ id, name: SYSTEM_LABEL[id] ?? columnLabel(steps, id) }))
}

/** 列表筛选（两个筛选互相独立，可叠加，都不填 = 全部票）。 */
export interface TicketListFilters {
  /** 流程 id；空 = 全部流程（老票没有 workflowId 时不排除）。 */
  workflowId?: string
  /** 当前节点 id；空 = 全部节点。 */
  node?: string
}

export function filterTickets(
  tickets: Ticket[],
  filters: TicketListFilters,
  project?: Pick<Project, 'defaultWorkflowId'> | undefined,
  workflows?: WorkflowDef[],
): Ticket[] {
  let out = filters.workflowId ? ticketsOfWorkflow(tickets, filters.workflowId, project, workflows) : tickets
  if (filters.node) out = out.filter((t) => t.status === filters.node)
  return out
}

export const PRIORITY_LABEL: Record<Priority, string> = { urgent: '紧急', high: '高', medium: '中', low: '低', none: '无' }

/** ⌘K 文本搜索：匹配标题 / 描述 / 编号；空串 = 不过滤。 */
export function searchTickets(tickets: Ticket[], query: string): Ticket[] {
  const q = query.trim().toLowerCase()
  if (!q) return tickets
  return tickets.filter((t) => `${t.title}\n${t.description}\n#${t.number}`.toLowerCase().includes(q))
}

/** 列表视图：每个状态分组内按更新时间倒序，最近更新的排最上面。 */
export function sortByUpdatedAtDesc<T extends Pick<Ticket, 'updatedAt'>>(items: T[]): T[] {
  return [...items].sort((a, b) => b.updatedAt - a.updatedAt)
}

export { legalTargets, remainingSteps }
