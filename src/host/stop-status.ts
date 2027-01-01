// 节点停止/等待状态分类（纯硬信号，不做自然语言猜测）：
// - waiting_feedback（待用户反馈）：未读 feedback/review 留言、alflow_ask_user（waiting_human）、
//   ALFLOW_RESULT.questions 非空、或平台原生待审批/用户输入工具调用未返回；
// - waiting_env（等待环境）：ticket.waitReason === 'waiting_env' 或环境租约 waiting / provisioning；
// - error_blocked（异常阻塞）：turn/end error、goal failed/blocked、ALFLOW_RESULT failed/blocked（无 questions）、
//   setupFailed、票 status=blocked、stuck、或 bindPending 未绑定；
// - stopped（已停止）：DSH 重启/进程退出导致中断、手动中断、暂停、或正常结束但无结果且无报错。
import type { InboxEvent, Ticket, TicketExecutionKind, WorkObligation } from '../domain/types'
import type { NodeRoundView } from './rounds'
import { stepIdOf } from '../domain/workflow'
import { isHumanWorkflowGate } from '../domain/route'
import { decisionKindOf } from '../domain/orchestrator'
import { isRenderableUserTodo } from '../domain/user-message'
import { childBucket, parentDeliveryBadge } from '../domain/subtask'
import { deriveRoundOutcome, lastGoal, lastTurnEnd, stuckReasonOf, type RoundEvent } from './round-outcome'
import { sessionFinished } from './settlement'
import { ticketMerged } from './local-docs'

export type StopStatusKind = 'waiting_feedback' | 'waiting_env' | 'error_blocked' | 'stopped'

export interface StopStatus {
  kind: StopStatusKind
  label: string
  detail: string
  nodeId?: string
  round?: number
  sessionId?: string
  agentName?: string
  canContinue: boolean
  feedbackInboxId?: string
  feedbackTitle?: string
  /** #131：用户待办的 action.target.focus，详情状态条「去处理」直达对应区块。 */
  feedbackFocus?: string
}

export const STOP_STATUS_LABEL: Record<StopStatusKind, string> = {
  waiting_feedback: '待用户反馈',
  waiting_env: '等待环境',
  error_blocked: '异常阻塞',
  stopped: '已停止',
}

const USER_INPUT_TOOLS = new Set(['request_user_input', 'ask_user', 'alflow_ask_user'])

function userFactFocus(event: { action?: { target?: { focus?: unknown } } }): string | undefined {
  const target = event.action?.target
  return typeof target?.focus === 'string' && target.focus ? target.focus : undefined
}

export interface PendingPlatformUserWait {
  kind: 'user_input' | 'plan'
  detail: string
}

/** 检查会话原始事件里是否停在平台原生的用户输入/审批等待态（纯结构化硬信号）。 */
export function pendingPlatformUserWait(events: RoundEvent[] | undefined): PendingPlatformUserWait | undefined {
  if (!events?.length) return undefined
  const pendingCallIds = new Map<string, string>()
  for (const e of events) {
    if (e.type === 'assistant/message') {
      const msg = ((e.data as { message?: unknown } | undefined)?.message ?? e.message) as { content?: unknown } | undefined
      const blocks = Array.isArray(msg?.content) ? msg.content : []
      for (const b of blocks) {
        const blk = b as { type?: unknown; name?: unknown; id?: unknown; toolCallId?: unknown } | null
        if (blk?.type !== 'tool-call' && blk?.type !== 'tool_use') continue
        const name = typeof blk.name === 'string' ? blk.name : ''
        if (!USER_INPUT_TOOLS.has(name)) continue
        const id = typeof blk.id === 'string' ? blk.id : typeof blk.toolCallId === 'string' ? blk.toolCallId : name
        pendingCallIds.set(id, name)
      }
    } else if (e.type === 'tool/result') {
      const d = e.data as { toolCallId?: unknown; id?: unknown; name?: unknown } | undefined
      const id = typeof d?.toolCallId === 'string' ? d.toolCallId : typeof d?.id === 'string' ? d.id : typeof d?.name === 'string' ? d.name : ''
      if (id) pendingCallIds.delete(id)
      else pendingCallIds.clear()
    }
  }
  if (pendingCallIds.size > 0) {
    return { kind: 'user_input', detail: '子代理正在等待用户输入或确认' }
  }
  let planActive = false
  for (const e of events) {
    if (e.type === 'plan/mode') {
      planActive = (e.data as { active?: unknown } | undefined)?.active === true
    }
  }
  if (planActive && sessionFinished(events)) {
    return { kind: 'plan', detail: 'Plan 方案已提交，等待用户确认' }
  }
  return undefined
}

function pickTargetRound(ticket: Ticket, rounds: NodeRoundView[]): NodeRoundView | undefined {
  // 只认当前节点。旧节点的 open/ended_no_result 不能让已经流转到后面的票
  // 再次显示「DSH 重启中断」，也不能盖住当前节点自己的 pass / fail。
  return rounds
    .filter((r) => r.nodeId === ticket.status && !r.supersededAt)
    .sort((a, b) => Number(b.latest) - Number(a.latest) || (b.startedAt ?? 0) - (a.startedAt ?? 0))[0]
}

export function classifyStopStatus(input: {
  ticket: Ticket
  rounds: NodeRoundView[]
  eventsBySession?: Record<string, RoundEvent[] | undefined>
  unreadInbox?: InboxEvent[]
  /** #155：本票工作项。用于识别「节点 questions → decisionKind='user'」的待用户回复（S2 不写 ticket.openQuestions）。 */
  obligations?: WorkObligation[]
  now?: number
  stuckMs?: number
}): StopStatus | undefined {
  const { ticket, rounds, eventsBySession = {}, unreadInbox = [], obligations = [], now = Date.now(), stuckMs = 15 * 60_000 } = input
  if (ticket.status === 'done' || ticket.status === 'cancelled') return undefined

  const ref = pickTargetRound(ticket, rounds)
  const events = ref?.sessionId ? eventsBySession[ref.sessionId] : undefined

  const planWait = ref?.sessionId ? pendingPlatformUserWait(events) : undefined
  if (planWait?.kind === 'plan') return undefined

  const targetMeta = ref
    ? {
        nodeId: ref.nodeId,
        round: ref.round,
        ...(ref.sessionId ? { sessionId: ref.sessionId } : {}),
        agentName: ref.agentName,
      }
    : { nodeId: ticket.status }

  // 1) 待用户反馈（纯硬信号；#131 只认用户侧事实）
  // 只认 canonical user pending 待办（#130 过滤后）：main-only 留言、result 活动、子代理中间 questions
  // 都不再让用户详情显示“待用户反馈”。不读 legacy type/kind/actor。
  const factTime = (e: InboxEvent) => (e as InboxEvent & { updatedAt?: number }).updatedAt ?? e.createdAt
  // 复用 #131 统一准入（ticket/project 需完整 target + focus，external 仅 http(s)），与客户端徽标/收件箱同源。
  const userFact = unreadInbox
    .filter((e) => isRenderableUserTodo(e))
    .sort((a, b) => factTime(b) - factTime(a))[0]
  if (userFact) {
    return {
      kind: 'waiting_feedback',
      label: STOP_STATUS_LABEL.waiting_feedback,
      // A-7：状态条只保留状态 + 去处理入口，不重复 whatUserMustDo/detail 正文。
      detail: '有需要你处理的待办',
      ...targetMeta,
      canContinue: !!ref,
      feedbackInboxId: userFact.id,
      feedbackTitle: userFact.title || '待办',
      ...(userFactFocus(userFact) ? { feedbackFocus: userFactFocus(userFact) } : {}),
    }
  }
  const userReplied = !!ref?.userRepliedAt && (!ref.startedAt || ref.userRepliedAt >= ref.startedAt)
  if (ticket.waitReason === 'waiting_human' && !userReplied) {
    const pendingQuestion = ticket.openQuestions
      ?.filter((question) => !question.resolvedAt && !question.repliedAt)
      .find((question) => !question.nodeId || question.nodeId === (ref?.nodeId ?? ticket.status))
    const step = ticket.workflowSteps.find((s) => s.id === ticket.status)
    const isHumanGate = isHumanWorkflowGate(ticket, step)
    // #155：waiting_human 被宿主 decisionKind='orchestration'（等待编排会话处理）复用时不等于「待用户反馈」。
    // 只有真有未决用户问题 / 人工确认 gate / 活跃的 decisionKind='user' 决策义务才显示等待用户；
    // 无这两类依据的等待不再误判成用户待办。S2 节点 questions 不写 ticket.openQuestions，
    // 它等的是 decision obligation（key_only 命中 K1–K4 / 有疑必问），必须算进来（审查 B1）。
    const userDecisionPending = obligations.some((item) =>
      item.ticketId === ticket.id
      && item.nodeId === ticket.status
      && item.kind === 'decision'
      && (item.state === 'pending' || item.state === 'leased' || item.state === 'waiting_user')
      && decisionKindOf(item) === 'user')
    if (pendingQuestion || isHumanGate || userDecisionPending) {
      return {
        kind: 'waiting_feedback',
        label: STOP_STATUS_LABEL.waiting_feedback,
        detail: '任务正在等待你的确认或回复',
        ...targetMeta,
        canContinue: !!ref,
        ...(pendingQuestion ? { feedbackTitle: pendingQuestion.question.slice(0, 80) } : {}),
      }
    }
  }
  const outcome = events ? deriveRoundOutcome(events) : undefined
  // #131：子代理 ALFLOW_RESULT.questions / send_message 中间提问归 main 队列，不推导用户等待。
  // 平台原生用户输入等待仍然保留（真实前端阻塞）。
  const platformWait = pendingPlatformUserWait(events)
  if (platformWait && ref && ref.live !== true) {
    return {
      kind: 'waiting_feedback',
      label: STOP_STATUS_LABEL.waiting_feedback,
      detail: platformWait.detail,
      ...targetMeta,
      canContinue: true,
    }
  }

  // 2) 等待环境（独立分类）
  if (ticket.waitReason === 'waiting_env' || ticket.env?.status === 'waiting' || ticket.env?.status === 'provisioning') {
    return {
      kind: 'waiting_env',
      label: STOP_STATUS_LABEL.waiting_env,
      detail: ticket.env?.status === 'provisioning' ? '测试环境正在准备中' : '正在排队等待测试环境资源',
      ...targetMeta,
      canContinue: false,
    }
  }

  // 3) 异常阻塞（纯硬信号）
  if (ticket.worktree?.setupFailed) {
    return {
      kind: 'error_blocked',
      label: STOP_STATUS_LABEL.error_blocked,
      detail: '环境初始化（setup）失败，请检查环境配置后重试',
      ...targetMeta,
      canContinue: true,
    }
  }
  if (ticket.status === 'blocked') {
    return {
      kind: 'error_blocked',
      label: STOP_STATUS_LABEL.error_blocked,
      detail: '任务已被标记为阻塞',
      ...targetMeta,
      canContinue: !!ref,
    }
  }
  // 已完成并回写结果的当前轮交给 deriveExecutionStatus 按 verdict 显示
  // 「待返工 / 等待推进」。只有没有 verdict 的兜底执行错误需要这里提前标成异常；
  // 绝不能因为 finishedAt 存在、会话已空闲就笼统显示「DSH 重启中断」。
  if (ref?.finishedAt) {
    const fallbackError = !ref.verdict
      && ref.resultStatus === 'failed'
    if (fallbackError) {
      return {
        kind: 'error_blocked',
        label: STOP_STATUS_LABEL.error_blocked,
        detail: `执行出错：${(ref.summary ?? '子代理本轮执行出错').slice(0, 160)}`,
        ...targetMeta,
        canContinue: true,
      }
    }
    if (!ref.verdict) {
      const turnEnd = lastTurnEnd(events)
      if (turnEnd?.kind === 'error') {
        return {
          kind: 'error_blocked',
          label: STOP_STATUS_LABEL.error_blocked,
          detail: turnEnd.error ? `执行出错：${turnEnd.error.slice(0, 160)}` : '子代理本轮执行出错',
          ...targetMeta,
          canContinue: true,
        }
      }
    }
    return undefined
  }
  if (ref) {
    if (ref.bindPending || !ref.sessionId) {
      return {
        kind: 'error_blocked',
        label: STOP_STATUS_LABEL.error_blocked,
        detail: '子代理会话未绑定（派发未拿到真实会话 ID）',
        ...targetMeta,
        canContinue: true,
      }
    }
    const stuck = ref.state === 'stuck' ? ref.stuckReason || '子代理长时间无响应' : ref.live === true ? stuckReasonOf(events, now, stuckMs) : undefined
    if (stuck) {
      return {
        kind: 'error_blocked',
        label: STOP_STATUS_LABEL.error_blocked,
        detail: stuck,
        ...targetMeta,
        canContinue: true,
      }
    }
    // 自动接回后宿主可能还没把持久化 state 改回 running；真实 status=running
    // 时必须以 live 为准，不能被陈旧的 ended_no_result 盖成「已停止」。
    if (ref.live === true && !ref.interruptedAt) return undefined
    const notRunning = ref.live === false || !!ref.interruptedAt || ref.state === 'ended_no_result'
    if (notRunning) {
      // host 已判定运行时中断并接管续跑：不要再被 turn/end 的平台错误盖成「异常阻塞」。
      if (ref.interruptedAt) {
        return {
          kind: 'stopped',
          label: STOP_STATUS_LABEL.stopped,
          detail: '运行时中断，可继续执行',
          ...targetMeta,
          canContinue: true,
        }
      }
      const turnEnd = lastTurnEnd(events)
      if (turnEnd?.kind === 'error') {
        return {
          kind: 'error_blocked',
          label: STOP_STATUS_LABEL.error_blocked,
          detail: turnEnd.error ? `执行出错：${turnEnd.error.slice(0, 160)}` : '子代理本轮执行出错',
          ...targetMeta,
          canContinue: true,
        }
      }
      const goal = lastGoal(events)
      if (goal?.phase === 'failed' || goal?.phase === 'blocked') {
        return {
          kind: 'error_blocked',
          label: STOP_STATUS_LABEL.error_blocked,
          detail: goal.phase === 'failed' ? '子代理目标执行失败' : '子代理目标已阻塞',
          ...targetMeta,
          canContinue: true,
        }
      }
      if (outcome?.source === 'result' && (outcome.status === 'failed' || outcome.status === 'blocked')) {
        return {
          kind: 'error_blocked',
          label: STOP_STATUS_LABEL.error_blocked,
          detail: outcome.summary.slice(0, 160) || (outcome.status === 'failed' ? '子代理回报失败' : '子代理回报阻塞'),
          ...targetMeta,
          canContinue: true,
        }
      }

      // 4) 正常/外部停止（已停止）：DSH 重启、手动中断、暂停、或提前结束未回写
      if (events?.length) {
        if (!sessionFinished(events)) {
          return {
            kind: 'stopped',
            label: STOP_STATUS_LABEL.stopped,
            detail: 'DSH 重启中断',
            ...targetMeta,
            canContinue: true,
          }
        }
        if (goal?.phase === 'paused') {
          return {
            kind: 'stopped',
            label: STOP_STATUS_LABEL.stopped,
            detail: '子代理目标已暂停',
            ...targetMeta,
            canContinue: true,
          }
        }
        return {
          kind: 'stopped',
          label: STOP_STATUS_LABEL.stopped,
          detail: '子代理已停下且未回写结果',
          ...targetMeta,
          canContinue: true,
        }
      }
      return {
        kind: 'stopped',
        label: STOP_STATUS_LABEL.stopped,
        detail: 'DSH 重启中断',
        ...targetMeta,
        canContinue: true,
      }
    }
  }

  return undefined
}

// ── 列表 / 看板 / 详情共用的执行状态 ──
// 单一事实来源：先看 stop-status 的硬信号，再看「当前节点最新一轮」。
// 之前看板自己猜状态（summary 里出现 failed 就算异常、拿不到当前节点就拿上一轮），
// 详情又只看 stop-status，于是同一张票出现「列表待推进、详情待用户反馈」。
export type { TicketExecutionKind } from '../domain/types'

export interface TicketExecutionStatus {
  kind: TicketExecutionKind
  /** 列表 / 看板只显示这个短标签；详细原因放 detail，hover 或详情页看。 */
  label: string
  detail: string
  /** 机器可读原因，供 UI 选择动作，不能从 detail 文案猜测。 */
  reasonCode?: 'plan_mode_limited'
  /** 其它设备执行时带上设备身份，UI 不展示设备码。 */
  deviceId?: string
  deviceName?: string
  nodeId?: string
  round?: number
  updatedAt?: number
}

/**
 * 非执行设备上的状态：优先用实时流送来的本机缓存；流还没到时按共享 executionState 给出可读兜底。
 * 设备名只来自用户自定义名称；拿不到时写“其他设备”，绝不回退显示设备码。
 */
export function deriveRemoteExecutionStatus(input: {
  ticket: Ticket
  deviceName?: string
}): TicketExecutionStatus | undefined {
  const { ticket } = input
  if (ticket.status === 'done' || ticket.status === 'cancelled') return undefined
  const deviceId = ticket.executionDeviceId
  if (!deviceId) return undefined
  const remote = ticket.remoteExecutionStatus
  if (remote?.deviceId === deviceId) {
    return {
      kind: remote.kind,
      label: remote.label,
      detail: remote.detail,
      ...(remote.reasonCode ? { reasonCode: remote.reasonCode } : {}),
      deviceId,
      deviceName: input.deviceName || remote.deviceName,
      ...(remote.nodeId ? { nodeId: remote.nodeId } : {}),
      ...(remote.round !== undefined ? { round: remote.round } : {}),
      updatedAt: remote.updatedAt,
    }
  }
  const deviceName = input.deviceName || '其他设备'
  if (ticket.env?.status === 'waiting' || ticket.env?.status === 'provisioning') {
    return {
      kind: 'waiting_env',
      label: '等待环境',
      detail: ticket.env.status === 'provisioning' ? `${deviceName} 正在准备测试环境` : `${deviceName} 正在排队等待测试环境`,
      deviceId,
      deviceName,
      updatedAt: ticket.updatedAt,
    }
  }
  if (ticket.waitReason === 'waiting_human') {
    return {
      kind: 'waiting_feedback',
      label: '等待回复',
      detail: `${deviceName} 上的执行正在等待用户回复`,
      deviceId,
      deviceName,
      updatedAt: ticket.updatedAt,
    }
  }
  if (ticket.executionState === 'blocked') {
    return {
      kind: 'error_blocked',
      label: '异常停止',
      detail: `${deviceName} 上的任务已阻塞`,
      deviceId,
      deviceName,
      updatedAt: ticket.updatedAt,
    }
  }
  if (ticket.executionState === 'side_effect') {
    return {
      kind: 'running',
      label: '运行中',
      detail: `${deviceName} 正在执行外部操作`,
      deviceId,
      deviceName,
      updatedAt: ticket.updatedAt,
    }
  }
  if (ticket.executionState === 'running') {
    return {
      kind: 'running',
      label: '运行中',
      detail: `${deviceName} 正在执行`,
      deviceId,
      deviceName,
      updatedAt: ticket.updatedAt,
    }
  }
  if (ticket.executionState === 'idle') {
    return {
      kind: 'waiting_advance',
      label: '等待推进',
      detail: `${deviceName} 已结束本轮，等待下一步`,
      deviceId,
      deviceName,
      updatedAt: ticket.updatedAt,
    }
  }
  return undefined
}

function nodeLabel(ticket: Ticket, nodeId: string): string {
  const step = ticket.workflowSteps.find((candidate) => stepIdOf(candidate) === nodeId)
  return step?.title || step?.name || nodeId
}

function nextNodeLabels(ticket: Ticket, fromNodeId: string): string[] {
  const targets = ticket.workflowEdges
    .filter((edge) => edge.from === fromNodeId && edge.kind !== 'reject')
    .map((edge) => edge.to)
  return [...new Set(targets)].slice(0, 2).map((nodeId) => nodeLabel(ticket, nodeId))
}

/**
 * 统一执行状态。`classifyStopStatus` 负责真正的停住 / 等待硬信号；
 * 这里补上「当前节点没派发」「本轮 pass 等 gate 流转」「plan 模式受限需要重派」等流程状态。
 */
export function deriveExecutionStatus(input: {
  ticket: Ticket
  rounds: NodeRoundView[]
  eventsBySession?: Record<string, RoundEvent[] | undefined>
  unreadInbox?: InboxEvent[]
  /** #155：本票工作项（传给 classifyStopStatus 的同一口径）。 */
  obligations?: WorkObligation[]
  now?: number
  stuckMs?: number
  /** 未完成的子任务；父任务依赖子任务时显示「等待子任务完成」，不能显示「待派发」。 */
  children?: Ticket[]
}): TicketExecutionStatus | undefined {
  const { ticket, rounds, eventsBySession = {}, unreadInbox = [], obligations, now = Date.now(), stuckMs = 15 * 60_000, children = [] } = input
  if (ticket.status === 'done' || ticket.status === 'cancelled') return undefined
  const openChildren = children.filter((child) => !child.archived && child.status !== 'done' && child.status !== 'cancelled')

  const current = rounds
    .filter((r) => r.nodeId === ticket.status && !r.supersededAt)
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
  const latest = current[0]
  const currentStep = ticket.workflowSteps.find((s) => stepIdOf(s) === ticket.status)
  const isUserGate = isHumanWorkflowGate(ticket, currentStep)

  // Plan 模式是平台限制，不是用户没回话：子代理交了计划却退不出 plan，
  // 需要切回默认模式重新派发（#87 就是这一类）。放在 classifyStopStatus 之前，
  // 否则 blocked + questions 会被归成「等待回复」，列表和详情又对不上。
  if (latest) {
    const platformWait = latest.sessionId ? pendingPlatformUserWait(eventsBySession[latest.sessionId]) : undefined
    const planWait = platformWait?.kind === 'plan' ? platformWait : undefined
    if (planWait) {
      return {
        kind: 'waiting_dispatch',
        label: '待重新派发',
        detail: planWait.detail,
        reasonCode: 'plan_mode_limited',
      }
    }
  }

  const stop = classifyStopStatus({ ticket, rounds, eventsBySession, unreadInbox, obligations, now, stuckMs })
  if (stop) {
    if (stop.kind === 'waiting_feedback') return { kind: 'waiting_feedback', label: '等待回复', detail: stop.detail }
    if (stop.kind === 'waiting_env') return { kind: 'waiting_env', label: '等待环境', detail: stop.detail }
    if (stop.kind === 'error_blocked') return { kind: 'error_blocked', label: '异常停止', detail: stop.detail }
    if (stop.kind === 'stopped') return { kind: 'stopped', label: '已停止', detail: stop.detail }
  }

  // #30 §4.2 父卡片徽标（优先级从高到低）：集成冲突 → 子任务阻塞 →（父任务自己的硬信号已在上面返回）→ 待集成 → 子任务等待回复 → 等待子任务完成。
  const parentBadge = children.length ? parentDeliveryBadge(ticket, children) : undefined
  if (parentBadge) return parentBadge
  const childWaitingIds = openChildren.filter((child) => childBucket(child) === 'waiting').map((child) => `#${child.number}`)
  if (childWaitingIds.length && !isUserGate) {
    return { kind: 'waiting_feedback', label: '等待回复', detail: `子任务等待你的回复：${childWaitingIds.join(' ')}` }
  }

  if (!latest) {
    // 用户 gate（例如 user-acceptance）不派发子代理，等的是用户确认，不是“待派发”。
    if (isUserGate) {
      return {
        kind: 'waiting_feedback',
        label: '等待用户验收',
        detail: '当前节点需要你确认验收通过 / 不通过',
      }
    }
    // 已存在的合并 / PR 证据说明结构化合并节点已经完成，不再误报“待派发”。
    if (
      currentStep
      && (currentStep.opens_pr === true || currentStep.evidence === 'merge' || currentStep.requiresAcceptedCommit === true)
      // #96 B6：与 docs 的 ticketMerged 同口径（含只合并关联仓的 repositoryMerges）。
      && ticketMerged(ticket)
    ) {
      return { kind: 'waiting_advance', label: '等待推进', detail: `「${nodeLabel(ticket, ticket.status)}」已完成，等待流转到下一节点` }
    }
    if (openChildren.length) {
      const childRunning = openChildren.some((child) => {
        const ref = child.nodeSessions?.[child.status]
        return !!ref && !ref.finishedAt && !ref.supersededAt && !ref.interruptedAt
      })
      return {
        kind: 'waiting_children',
        label: '等待子任务完成',
        detail: childRunning ? '子任务执行中' : '子任务进行中',
      }
    }
    if (ticket.autoAdvance) {
      return {
        kind: 'waiting_dispatch',
        label: '待派发',
        detail: `已自动流转到「${nodeLabel(ticket, ticket.autoAdvance.toNodeId)}」，宿主持久工作项将在后台派发`,
      }
    }
    return { kind: 'not_started', label: '待派发', detail: `「${nodeLabel(ticket, ticket.status)}」尚未派发子代理` }
  }

  if (!latest.finishedAt) {
    if (latest.bindPending || !latest.sessionId) {
      return { kind: 'error_blocked', label: '异常停止', detail: '子代理会话未绑定' }
    }
    return { kind: 'running', label: '运行中', detail: '执行中' }
  }

  if (openChildren.length) {
    const childRunning = openChildren.some((child) => {
      const ref = child.nodeSessions?.[child.status]
      return !!ref && !ref.finishedAt && !ref.supersededAt && !ref.interruptedAt
    })
    return {
      kind: 'waiting_children',
      label: '等待子任务完成',
      detail: childRunning ? '子任务执行中' : '子任务进行中',
    }
  }

  if (latest.verdict === 'fail') {
    const summary = latest.summary?.replace(/^\[[^\]]+\]\s*/, '').trim()
    return {
      kind: 'error_blocked',
      label: '待返工',
      detail: summary ? `本轮未通过：${summary}` : '本轮未通过，需要重新派发或处理',
    }
  }
  if (latest.verdict === 'pass') {
    const next = nextNodeLabels(ticket, ticket.status)
    return {
      kind: 'waiting_advance',
      label: '等待推进',
      detail: next.length
        ? `「${nodeLabel(ticket, ticket.status)}」已通过，下一步：${next.join(' / ')}`
        : `「${nodeLabel(ticket, ticket.status)}」已通过，等待流转到下一节点`,
    }
  }
  if (latest.state === 'ended_no_result' || latest.state === 'interrupted' || latest.interruptedAt) {
    return { kind: 'stopped', label: '已停止', detail: '本轮已中断，未回写结果' }
  }
  return {
    kind: 'waiting_advance',
    label: '等待推进',
    detail: `「${nodeLabel(ticket, ticket.status)}」本轮已结束，等待流转或派发下一轮`,
  }
}
