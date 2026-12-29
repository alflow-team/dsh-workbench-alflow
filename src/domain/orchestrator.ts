// #55 流程推进不依赖编排会话在线：纯函数层。
// 「谁来推进」从「活着的 main 会话」换成「宿主 + 任一可接管会话」：
//   R1-2 等待中的事项归谁处理（decisionKind）；
//   R2   替代证据放行策略（节点 > 项目 > 默认 ask）；
//   R3   编排会话候选（票 sessionId ?? 项目 main）与无主票聚合收件箱；
//   R4   排队 / 等待中的工作项在快照里的原因分类。
// 这里不做 IO、不读平台服务；探测与标记由 host worker / service 调这些原语完成。
import { randomUUID } from 'node:crypto'
import { isFinalStatus } from './system-states'
import { RATE_LIMIT_CIRCUIT_STRIKES } from './rate-limit'
import { appendLegacyAlertToState } from './messages'
import { findStep } from './workflow'
import type {
  AlternativeEvidencePolicy,
  DecisionKind,
  Project,
  Store,
  Ticket,
  WorkflowStepDef,
  WorkObligation,
} from './types'

/** R3-1：编排会话候选的可达性。live = agents.get 命中；cold = resolveAgent 冷恢复成功；unreachable = 都拿不到。 */
export type OrchestratorReachability = 'live' | 'cold' | 'unreachable'
export type OrchestratorProbe = (sessionId: string) => Promise<OrchestratorReachability>

/**
 * R3-1：编排会话候选 = 票 sessionId ?? 项目 main（与 dispatch() 的回退口径一致）。
 * implicitInherit=false（settings.implicitOrchestratorInherit）时关闭隐式继承，只认票自己的会话。
 */
export function orchestratorCandidate(
  ticket: Pick<Ticket, 'sessionId'>,
  project: Pick<Project, 'mainSessionId'> | undefined | null,
  options: { implicitInherit?: boolean } = {},
): string | undefined {
  if (ticket.sessionId) return ticket.sessionId
  if (options.implicitInherit === false) return undefined
  return project?.mainSessionId || undefined
}

/** 读设置：隐式继承默认开启，只有显式 false 才关闭。 */
export function implicitInheritEnabled(settings: Store['settings'] | undefined): boolean {
  return settings?.implicitOrchestratorInherit !== false
}

/** R2-1：替代证据策略解析（节点 > 项目 > 默认 ask）；命中即止。 */
export function resolveAlternativeEvidencePolicy(
  step: Pick<WorkflowStepDef, 'acceptAlternativeEvidence'> | undefined | null,
  project: Pick<Project, 'evidencePolicy'> | undefined | null,
): { policy: AlternativeEvidencePolicy; source: 'step' | 'project' | 'default' } {
  if (step?.acceptAlternativeEvidence === true) return { policy: 'accept', source: 'step' }
  if (step?.acceptAlternativeEvidence === false) return { policy: 'ask', source: 'step' }
  const projectPolicy = project?.evidencePolicy?.alternativeEvidence
  if (projectPolicy === 'accept' || projectPolicy === 'ask') return { policy: projectPolicy, source: 'project' }
  return { policy: 'ask', source: 'default' }
}

/**
 * R2-2：替代证据 pass 能否视同当前功能测试。
 * 必须同时满足：策略 accept、functionalTest.verdict='pass'、evidenceKind='alternative'、commit = 分支 HEAD。
 * commit ≠ HEAD（分支已前进）一律不放行——不放宽到过期证据。
 */
export function alternativeEvidenceSatisfiesTest(input: {
  ticket: Pick<Ticket, 'functionalTest'>
  branchHead: string | undefined
  step?: Pick<WorkflowStepDef, 'acceptAlternativeEvidence'> | undefined | null
  project?: Pick<Project, 'evidencePolicy'> | undefined | null
}): { accepted: boolean; source: 'step' | 'project' | 'default' } {
  const { policy, source } = resolveAlternativeEvidencePolicy(input.step, input.project)
  const test = input.ticket.functionalTest
  const accepted = policy === 'accept'
    && !!input.branchHead
    && test?.verdict === 'pass'
    && test.evidenceKind === 'alternative'
    && test.commit === input.branchHead
  return { accepted, source }
}

/**
 * R1-2：宿主生成的 decision 归谁处理。
 * 只有「等待用户回复 / 确认 / 审批」这类用户本人才能拍板的事项是 user；
 * 其余（多分支去向、目标节点风险、替代证据放行、绑定歧义、无编排会话、缺角色、集成冲突……）main 都能决定。
 */
const USER_DECISION_REASONS: ReadonlySet<string> = new Set([
  '等待用户审批',
  '子代理提出问题，等待用户回复',
  '合并前缺少绑定当前 commit 的用户验收记录',
  '正式发布前缺少批准的 ReleasePlan',
])

export function classifyDecisionReason(reason: string): DecisionKind {
  return USER_DECISION_REASONS.has(reason) ? 'user' : 'orchestration'
}

/** 工作项上的决策归属；老数据没有 decisionKind 时按 user 保守处理（不被继承自动关闭）。 */
export function decisionKindOf(item: Pick<WorkObligation, 'decisionKind'>): DecisionKind {
  return item.decisionKind === 'orchestration' ? 'orchestration' : 'user'
}

/**
 * 宿主推进撞到结构化门禁后转入等待：这条等待归谁处理。
 * 只有正式发布审批必须由用户本人拍板；其余（预览 / 功能测试 / 合并 / 发布计划 / 子任务 / 轮次）编排会话都能处理。
 */
export function waitingGateDecisionKind(code: string): DecisionKind {
  return code === 'release_approval_required' ? 'user' : 'orchestration'
}

/** R3-3：claim 继承时「无编排会话」类决策的 dedupeKey 后缀。 */
export const NO_MAIN_DECISION_SUFFIX = ':no-main'
/** R2-3：替代证据未声明策略时的编排决策 dedupeKey 后缀。 */
export const ALTERNATIVE_EVIDENCE_DECISION_SUFFIX = ':alternative-evidence'

export function isNoMainDecision(item: Pick<WorkObligation, 'kind' | 'dedupeKey'>): boolean {
  return item.kind === 'decision' && item.dedupeKey.endsWith(NO_MAIN_DECISION_SUFFIX)
}

export function isAlternativeEvidenceDecision(item: Pick<WorkObligation, 'kind' | 'dedupeKey'>): boolean {
  return item.kind === 'decision' && item.dedupeKey.endsWith(ALTERNATIVE_EVIDENCE_DECISION_SUFFIX)
}

/** R4-1：排队 / 等待中的工作项在快照里的原因。 */
export type QueueReason =
  | 'not_current_node'
  | 'waiting_env'
  | 'waiting_human'
  | 'backoff'
  | 'orchestrator_unreachable'
  | 'pending'
  | 'executing'
  /** #80：并发闸门本周期跳过（达 maxConcurrentDispatches）。 */
  | 'concurrency_limit'
  /** #80：429 独立退避中（优先于通用 backoff）。 */
  | 'rate_limited'

const KIND_LABEL: Record<WorkObligation['kind'], string> = {
  dispatch: '派发',
  recover: '恢复派发',
  advance: '推进',
  decision: '决策',
  held: '暂缓派发',
}

export function obligationKindLabel(kind: WorkObligation['kind']): string {
  return KIND_LABEL[kind]
}

function clock(ms: number): string {
  const date = new Date(ms)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

/** 派发 / 恢复类工作项是否卡在「编排会话不可达」。 */
export function orchestratorUnreachableFor(item: Pick<WorkObligation, 'kind' | 'lastError'>, ticket: Pick<Ticket, 'orchestratorOrphaned'> | undefined): boolean {
  if (item.kind !== 'dispatch' && item.kind !== 'recover') return false
  if (ticket?.orchestratorOrphaned) return true
  return /没有编排会话|无法加载编排会话/u.test(item.lastError ?? '')
}

/**
 * R4-1：按工作项 + 票面现状分类排队原因，并给出建议动作。
 * 顺序即优先级：非当前节点 > 环境等待 > 人工等待 > 执行中 > 编排不可达 > 退避 > 待领取。
 * 编排不可达排在退避之前：派发失败进入退避往往正是「编排会话不可达」造成的，优先给出「claim 接管」这个可执行动作。
 */
export function classifyQueueReason(input: {
  item: WorkObligation
  ticket: Pick<Ticket, 'status' | 'orchestratorOrphaned'> | undefined
  now: number
}): { reason: QueueReason; suggestedAction: string } {
  const { item, ticket, now } = input
  if (ticket && ticket.status !== item.nodeId) {
    return {
      reason: 'not_current_node',
      suggestedAction: '#41 已改为拒绝新入队；遗留项由对账关闭。',
    }
  }
  if (item.state === 'waiting_user' && item.manualOnly) {
    return {
      reason: 'waiting_env',
      suggestedAction: 'alflow_env_status / alflow_deploy_preview',
    }
  }
  if (item.state === 'waiting_user') {
    const kind = decisionKindOf(item)
    return {
      reason: 'waiting_human',
      suggestedAction: kind === 'orchestration'
        ? '等待编排会话处理：alflow_move_ticket(overrideReason) / alflow_dispatch(force=true)，或由任一会话 alflow_claim_main 接管。'
        : '等待用户处理：alflow_ask_user / 用户在任务详情里操作。',
    }
  }
  if (item.state === 'leased') {
    return { reason: 'executing', suggestedAction: 'worker 正在执行；稍候再看。' }
  }
  if (item.kind === 'held') {
    return {
      reason: 'pending',
      suggestedAction: `main 指定暂不派发，${clock(item.availableAt)} 自动放行；也可立即 alflow_dispatch 显式派发。`,
    }
  }
  // #80：工作项标记优先于「编排不可达 / 通用退避」——闸门与限流各有独立建议动作。
  if (item.state === 'pending' && item.gateSkip) {
    return {
      reason: 'concurrency_limit',
      suggestedAction:
        `本机并发已达上限（当前 ${item.gateSkip.running} / 上限 ${item.gateSkip.limit}），下个周期自动派发；` +
        '如需更快可调高 settings.maxConcurrentDispatches。',
    }
  }
  if (item.rateLimit && item.availableAt > now) {
    return {
      reason: 'rate_limited',
      suggestedAction:
        `账号限流退避中，${clock(item.availableAt)} 重试（第 ${item.rateLimit.strike} 次限流）；` +
        `连续 ${RATE_LIMIT_CIRCUIT_STRIKES} 次将熔断为 blocked(waiting_host)。`,
    }
  }
  if (orchestratorUnreachableFor(item, ticket)) {
    return {
      reason: 'orchestrator_unreachable',
      suggestedAction: 'alflow_claim_main / alflow_claim_ticket 接管。',
    }
  }
  if (item.availableAt > now) {
    return {
      reason: 'backoff',
      suggestedAction: `第 ${item.attempts} 次失败，${clock(item.availableAt)} 重试；alflow_dispatch(force=true) 立即重派。`,
    }
  }
  return { reason: 'pending', suggestedAction: '下个周期派发（worker 单飞，每轮 ≤ 2 项）。' }
}

/** R3-3：claim 继承结果。 */
export interface InheritedTicket {
  ticketId: string
  number: number
  nodeId: string
  /** 被重排回 pending 的 dispatch / recover 工作项 id。 */
  requeued: string[]
}

export interface PendingDecision {
  ticketId: string
  number: number
  nodeId: string
  reason: string
  decisionKind: DecisionKind
  suggestedAction: string
}

export interface InheritanceResult {
  inherited: InheritedTicket[]
  pendingDecisions: PendingDecision[]
}

/** 票是否需要编排会话才能继续推进（孤儿判定 / 聚合收件箱只关心这些票）。 */
export function ticketNeedsOrchestrator(
  ticket: Pick<Ticket, 'id' | 'status' | 'nodeSessions' | 'autoDispatch' | 'workflowSteps'>,
  obligations: WorkObligation[],
): boolean {
  const active = obligations.filter((item) =>
    item.ticketId === ticket.id
    && (item.state === 'pending' || item.state === 'leased' || item.state === 'waiting_user'))
  if (active.some((item) => item.kind === 'dispatch' || item.kind === 'recover' || item.kind === 'advance')) return true
  if (active.some((item) => item.kind === 'decision' && decisionKindOf(item) === 'orchestration')) return true
  // 没有活跃工作项但停在可派发节点、且没有在跑的轮次：下一个周期会生成 dispatch / no-main 决策。
  if (ticket.autoDispatch === false) return false
  const step = findStep(ticket.workflowSteps, ticket.status)
  if (!step?.assigneeRole || step.approvalBy === 'user' || (step.gate === true && !step.assigneeRole)) return false
  const ref = ticket.nodeSessions?.[ticket.status]
  return !ref || !!ref.finishedAt || !!ref.interruptedAt || !!ref.supersededAt
}

/** 项目内当前标记为无主的票（非归档、非终态）。 */
export function orphanedTicketsOf(state: Pick<Store, 'tickets'>, projectId: string): Ticket[] {
  return state.tickets
    .filter((ticket) => ticket.projectId === projectId && !ticket.archived && !isFinalStatus(ticket.status) && !!ticket.orchestratorOrphaned)
    .sort((a, b) => a.number - b.number)
}

export const ORPHAN_INBOX_DEDUPE_PREFIX = 'orchestrator-orphan:'

export function orphanInboxDedupeKey(projectId: string): string {
  return `${ORPHAN_INBOX_DEDUPE_PREFIX}${projectId}`
}

function orphanDetail(tickets: Ticket[]): string {
  const listed = tickets
    .slice(0, 20)
    .map((ticket) => `#${ticket.number}（${ticket.status}）`)
    .join(' ')
  const more = tickets.length > 20 ? ` 等 ${tickets.length} 张` : ''
  return `${tickets.length} 张票等待接管：${listed}${more}。在任意会话调用 alflow_claim_main 即自动继承。`
}

/**
 * R3-4：每项目一条「N 张票等待接管」聚合事件（不再逐票写 no-main 收件箱）。
 * 计数变化：未读 → 原地更新；已读且出现新孤儿票 → 置未读并更新；N=0 → 置已读。
 * 返回是否改动了 state.inbox。
 */
export function syncOrchestratorOrphanInbox(state: Store, projectId: string, now: number): boolean {
  state.inbox ??= []
  const orphans = orphanedTicketsOf(state, projectId)
  const dedupeKey = orphanInboxDedupeKey(projectId)
  const existing = state.inbox.find((event) => event.dedupeKey === dedupeKey)
  if (!orphans.length) {
    if (!existing || existing.read) return false
    existing.read = true
    existing.detail = '没有等待接管的票。'
    existing.relatedTicketIds = []
    return true
  }
  const relatedTicketIds = orphans.map((ticket) => ticket.id)
  const detail = orphanDetail(orphans)
  if (!existing) {
    appendLegacyAlertToState(state, {
      id: randomUUID(),
      type: 'user_action_required',
      projectId,
      actor: 'host',
      detail,
      createdAt: now,
      read: false,
      reason: 'orchestrator_orphan',
      dedupeKey,
      relatedTicketIds,
    })
    return true
  }
  const previous = existing.relatedTicketIds ?? []
  const hasNew = relatedTicketIds.some((id) => !previous.includes(id))
  const changed = existing.detail !== detail
    || existing.relatedTicketIds?.length !== relatedTicketIds.length
    || hasNew
  existing.detail = detail
  existing.relatedTicketIds = relatedTicketIds
  if (!existing.read) {
    if (changed) existing.createdAt = now
    return changed
  }
  // 已读：只有出现新的孤儿票才重新置未读，避免每次周期都刷提醒。
  if (!hasNew) return changed
  existing.read = false
  existing.createdAt = now
  return true
}
